/**
 * AnamorphicSessionCipher.js
 * ─────────────────────────────────────────────────────────────────────────
 * JS port of anamorphic_session_cipher.py from the prototype.
 *
 * Subclasses SessionCipher and overrides the two AEAD hooks:
 *   this.encryptJob            (arrow fn assigned in constructor) → getCiphertext
 *   this.doDecryptWhisperMessage (arrow fn assigned in constructor) → getPlaintext
 *
 * Both are assigned as own properties in the constructor, which is the
 * correct way to override arrow-function properties set by the parent.
 * Using `get encryptJob()` on the subclass prototype does NOT work because
 * the parent already assigns `this.encryptJob = ...` in its constructor,
 * making it a non-configurable own property that shadows the getter.
 *
 * Ratchet IV hook:
 *   keys = HKDF(chain.messageKeys[counter], zeros32, "WhisperMessageKeys")
 *   keys[0] = cipher key  (T1)
 *   keys[1] = mac key     (T2)
 *   keys[2] = message IV  (T3) ← we use this as message_iv for our HKDF
 *
 * Inner-secret derivation (mirrors _derive_inner_secrets in prototype):
 *   HKDF-SHA256(ikm=message_iv, salt=zeros32, info="anamorphic-aead-v2")
 *     → k_cover[0:32], k_hidden[32:64],
 *       nonce_cover[64:76], nonce_hidden[76:88],
 *       y0_raw[88:152], y1_raw[152:216]
 */

import {
  SessionCipher,
  SignalProtocolAddress,
} from '@privacyresearch/libsignal-protocol-typescript'

// Static imports — avoids dynamic import() inside hot path
import * as ProtobufTs from '@privacyresearch/libsignal-protocol-protobuf-ts'
import * as base64     from 'base64-js'

// ─── Constants ────────────────────────────────────────────────────────────

const FORMAT_VERSION = 0x01
const AES_KEY_BYTES  = 32
const NONCE_BYTES    = 12
const HKDF_INFO      = 'anamorphic-aead-v2'
const PLACEHOLDER_PI = '00'.repeat(32)

// ─── Inner-secret derivation ──────────────────────────────────────────────
// Mirrors _derive_inner_secrets() in anamorphic_session_cipher.py

async function deriveInnerSecrets(messageIv, p0Bits, p1Bits) {
  const infoBytes = new TextEncoder().encode(HKDF_INFO)
  const infoExt   = new TextEncoder().encode(HKDF_INFO + '-ext')
  const salt      = new ArrayBuffer(32) // zeros

  // WebCrypto HKDF — flexible output length
  const out1 = await _hkdfExpand(messageIv, salt, infoBytes, 96)   // bytes 0–95
  const out2 = await _hkdfExpand(messageIv, salt, infoExt,   128)  // bytes 96–215 (take 120)

  const buf = new Uint8Array(224)
  buf.set(new Uint8Array(out1), 0)
  buf.set(new Uint8Array(out2), 96)

  let pos = 0
  const kCover      = buf.slice(pos, pos + AES_KEY_BYTES); pos += AES_KEY_BYTES
  const kHidden     = buf.slice(pos, pos + AES_KEY_BYTES); pos += AES_KEY_BYTES
  const nonceCover  = buf.slice(pos, pos + NONCE_BYTES);   pos += NONCE_BYTES
  const nonceHidden = buf.slice(pos, pos + NONCE_BYTES);   pos += NONCE_BYTES
  const y0Raw       = buf.slice(pos, pos + 64);            pos += 64
  const y1Raw       = buf.slice(pos, pos + 64)

  const y0 = (bytesToBigInt(y0Raw) % ((1n << BigInt(p0Bits)) - 4n)) + 2n
  const y1 = (bytesToBigInt(y1Raw) % ((1n << BigInt(p1Bits)) - 4n)) + 2n

  return { kCover, kHidden, nonceCover, nonceHidden, y0, y1 }
}

async function _hkdfExpand(ikm, salt, info, length) {
  const key  = await crypto.subtle.importKey('raw', ikm, { name: 'HKDF' }, false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, length * 8)
  return bits
}

// ─── AES-256-GCM ──────────────────────────────────────────────────────────

async function aesGcmEncrypt(keyBytes, nonce, plaintext) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt'])
  return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, plaintext))
}

async function aesGcmDecrypt(keyBytes, nonce, ciphertext) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['decrypt'])
  return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ciphertext))
}

// ─── ElGamal integer KEM ─────────────────────────────────────────────────

function powMod(base, exp, mod) {
  let r = 1n; base = base % mod
  while (exp > 0n) {
    if (exp & 1n) r = r * base % mod
    exp >>= 1n; base = base * base % mod
  }
  return r
}

function modInverse(a, m) {
  let [or, r, os, s] = [a, m, 1n, 0n]
  while (r !== 0n) {
    const q = or / r;
    [or, r] = [r, or - q * r];
    [os, s] = [s, os - q * s]
  }
  return ((os % m) + m) % m
}

function bytesToBigInt(bytes) {
  let n = 0n; for (const b of bytes) n = (n << 8n) | BigInt(b); return n
}

function bigIntToBytes32(n) {
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex
  const raw = new Uint8Array(hex.length / 2)
  for (let i = 0; i < raw.length; i++) raw[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  const out = new Uint8Array(AES_KEY_BYTES); out.set(raw, AES_KEY_BYTES - raw.length); return out
}

function elGamalEncryptInt(pk, mInt, y) {
  const p = BigInt(pk.p), g = BigInt(pk.g), h = BigInt(pk.h)
  const c1 = powMod(g, y, p)
  const s  = powMod(h, y, p)
  const c2 = (mInt * s) % p
  return { c1, c2 }
}

function elGamalDecryptInt(sk, ct) {
  const x = BigInt(sk.x), p = BigInt(sk.p)
  const s    = powMod(BigInt(ct.c1), x, p)
  const sInv = modInverse(s, p)
  return (BigInt(ct.c2) * sInv) % p
}

// ─── Wire serialization ───────────────────────────────────────────────────

function buf2hex(buf) { return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2,'0')).join('') }
function hex2buf(hex) {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out.buffer
}

function serialize(ct0, ct1, coverBlob, hiddenBlob) {
  const body = {
    ct0:    { c1: '0x' + ct0.c1.toString(16), c2: '0x' + ct0.c2.toString(16) },
    ct1:    { c1: '0x' + ct1.c1.toString(16), c2: '0x' + ct1.c2.toString(16) },
    pi:     PLACEHOLDER_PI,
    cover:  buf2hex(coverBlob),
    hidden: buf2hex(hiddenBlob),
  }
  const jsonBytes = new TextEncoder().encode(JSON.stringify(body))
  const out = new Uint8Array(1 + jsonBytes.length)
  out[0] = FORMAT_VERSION; out.set(jsonBytes, 1)
  return out.buffer
}

function deserialize(data) {
  const bytes = new Uint8Array(data)
  if (bytes[0] !== FORMAT_VERSION)
    throw new Error(`Unrecognized anamorphic ciphertext format (version=${bytes[0]})`)
  const body = JSON.parse(new TextDecoder().decode(bytes.slice(1)))
  return {
    ct0:       { c1: BigInt(body.ct0.c1), c2: BigInt(body.ct0.c2) },
    ct1:       { c1: BigInt(body.ct1.c1), c2: BigInt(body.ct1.c2) },
    coverBlob:  hex2buf(body.cover),
    hiddenBlob: hex2buf(body.hidden),
  }
}

// ─── uint8Array ↔ binary string (same helper as library) ──────────────────

function uint8ArrayToString(arr) {
  return Array.from(arr).map(c => String.fromCharCode(c)).join('')
}

function uint8ArrayToArrayBuffer(arr) {
  return arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength)
}

// ─── AnamorphicSessionCipher ──────────────────────────────────────────────

export class AnamorphicSessionCipher extends SessionCipher {
  constructor(storage, remoteAddress, myASK, myDkey, peerAPK = null) {
    super(storage, remoteAddress)
    this._myASK         = myASK
    this._myDkey        = myDkey
    this._peerAPK       = peerAPK
    this._pendingCover  = null
    this._pendingHidden = null
    this._lastDecrypted = null

    // ── Override encryptJob as own property ───────────────────────────────
    // The parent assigns this.encryptJob = async (buffer) => {...} in its
    // constructor. We overwrite it here, after super(), so our version wins.
    this.encryptJob = async (_buffer) => {
      if (this._pendingCover === null || this._pendingHidden === null)
        throw new Error('Use encryptPair(cover, hidden) — not encrypt() directly')

      const { WhisperMessage, PreKeyWhisperMessage } = ProtobufTs
      const Internal = await _getInternal()
      const address  = this.remoteAddress.toString()

      const [ourIdentityKey, myRegistrationId, record] = await this.loadKeysAndRecord(address)
      if (!record)        throw new Error('No session record for ' + address)
      if (!ourIdentityKey) throw new Error('No identity key')

      const msg = WhisperMessage.fromJSON({})
      const { session, chain } = await this.prepareChain(address, record, msg)

      // Derive Signal message keys — T1=cipherKey T2=macKey T3=messageIv
      const keys = await Internal.HKDF(
        chain.messageKeys[chain.chainKey.counter],
        new ArrayBuffer(32),
        'WhisperMessageKeys'
      )
      delete chain.messageKeys[chain.chainKey.counter]
      msg.counter         = chain.chainKey.counter
      msg.previousCounter = session.currentRatchet.previousCounter

      // ── Anamorphic AEAD using ratchet IV ──────────────────────────────
      const messageIv = keys[2]
      const pk0 = this._peerAPK.pk0, pk1 = this._peerAPK.pk1
      const p0Bits = BigInt(pk0.p).toString(2).length
      const p1Bits = BigInt(pk1.p).toString(2).length

      const { kCover, kHidden, nonceCover, nonceHidden, y0, y1 } =
        await deriveInnerSecrets(messageIv, p0Bits, p1Bits)

      const coverBlob  = await aesGcmEncrypt(kCover,  nonceCover,  new TextEncoder().encode(this._pendingCover))
      const hiddenBlob = await aesGcmEncrypt(kHidden, nonceHidden, new TextEncoder().encode(this._pendingHidden))

      const ct0 = elGamalEncryptInt(pk0, bytesToBigInt(kCover),  y0)
      const ct1 = elGamalEncryptInt(pk1, bytesToBigInt(kHidden), y1)

      msg.ciphertext = new Uint8Array(serialize(ct0, ct1, coverBlob, hiddenBlob))

      // ── MAC + framing (identical to parent) ───────────────────────────
      const encodedMsg = WhisperMessage.encode(msg).finish()
      const macInput   = new Uint8Array(encodedMsg.byteLength + 67)
      macInput.set(new Uint8Array(ourIdentityKey.pubKey))
      macInput.set(new Uint8Array(session.indexInfo.remoteIdentityKey), 33)
      macInput[66] = (3 << 4) | 3
      macInput.set(new Uint8Array(encodedMsg), 67)
      const mac = await Internal.crypto.sign(keys[1], macInput.buffer)

      const encodedMsgWithMAC = new Uint8Array(encodedMsg.byteLength + 9)
      encodedMsgWithMAC[0] = (3 << 4) | 3
      encodedMsgWithMAC.set(new Uint8Array(encodedMsg), 1)
      encodedMsgWithMAC.set(new Uint8Array(mac, 0, 8), encodedMsg.byteLength + 1)

      await this.storage.isTrustedIdentity(this.remoteAddress.getName(), session.indexInfo.remoteIdentityKey, 1)
      this.storage.saveIdentity(address, session.indexInfo.remoteIdentityKey)
      record.updateSessionState(session)
      await this.storage.storeSession(address, record.serialize())

      if (session.pendingPreKey !== undefined) {
        const preKeyMsg = PreKeyWhisperMessage.fromJSON({})
        preKeyMsg.identityKey    = new Uint8Array(ourIdentityKey.pubKey)
        preKeyMsg.registrationId = myRegistrationId
        preKeyMsg.baseKey        = new Uint8Array(session.pendingPreKey.baseKey)
        if (session.pendingPreKey.preKeyId) preKeyMsg.preKeyId = session.pendingPreKey.preKeyId
        preKeyMsg.signedPreKeyId = session.pendingPreKey.signedKeyId
        preKeyMsg.message        = encodedMsgWithMAC
        const enc = PreKeyWhisperMessage.encode(preKeyMsg).finish()
        return { type: 3, body: String.fromCharCode((3 << 4) | 3) + uint8ArrayToString(enc), registrationId: session.registrationId }
      }
      return { type: 1, body: uint8ArrayToString(encodedMsgWithMAC), registrationId: session.registrationId }
    }

    // ── Override doDecryptWhisperMessage as own property ──────────────────
    // The parent calls this.doDecryptWhisperMessage() from decryptWithSessionList.
    // We assign it as an own property so our version is called instead of the prototype method.
    this.doDecryptWhisperMessage = async (messageBytes, session) => {
      const { WhisperMessage } = ProtobufTs
      const Internal  = await _getInternal()

      const version = new Uint8Array(messageBytes)[0]
      if ((version & 0xf) > 3 || version >> 4 < 3)
        throw new Error('Incompatible WhisperMessage version: ' + version)

      const messageProto = messageBytes.slice(1, messageBytes.byteLength - 8)
      const mac          = messageBytes.slice(messageBytes.byteLength - 8)
      const message      = WhisperMessage.decode(new Uint8Array(messageProto))
      const remoteKey    = uint8ArrayToArrayBuffer(message.ephemeralKey)

      if (!session) throw new Error('No session for ' + this.remoteAddress.toString())

      await this.maybeStepRatchet(session, remoteKey, message.previousCounter)

      const chain = session.chains[base64.fromByteArray(message.ephemeralKey)]
      await this.fillMessageKeys(chain, message.counter)

      const messageKey = chain.messageKeys[message.counter]
      if (!messageKey) {
        const e = new Error('Message key not found — counter repeated or key not filled')
        e.name = 'MessageCounterError'; throw e
      }
      delete chain.messageKeys[message.counter]

      // Derive Signal message keys
      const keys = await Internal.HKDF(messageKey, new ArrayBuffer(32), 'WhisperMessageKeys')

      // Verify MAC
      const ourIK = await this.storage.getIdentityKeyPair()
      if (!ourIK) throw new Error('Our identity key is missing')
      const macInput = new Uint8Array(messageProto.byteLength + 67)
      macInput.set(new Uint8Array(session.indexInfo.remoteIdentityKey))
      macInput.set(new Uint8Array(ourIK.pubKey), 33)
      macInput[66] = (3 << 4) | 3
      macInput.set(new Uint8Array(messageProto), 67)
      await Internal.verifyMAC(macInput.buffer, keys[1], mac, 8)

      // ── Anamorphic AEAD decrypt ────────────────────────────────────────
      const messageIv = keys[2]
      const sk0 = this._myASK
      const sk1 = this._myDkey.sk1 ?? this._myDkey

      const { nonceCover, nonceHidden } = await deriveInnerSecrets(
        messageIv,
        BigInt(sk0.p).toString(2).length,
        BigInt(sk1.p).toString(2).length
      )

      const { ct0, ct1, coverBlob, hiddenBlob } =
        deserialize(uint8ArrayToArrayBuffer(message.ciphertext))

      const kCoverBytes  = bigIntToBytes32(elGamalDecryptInt(sk0, ct0))
      const kHiddenBytes = bigIntToBytes32(elGamalDecryptInt(sk1, ct1))

      const coverBytes  = await aesGcmDecrypt(kCoverBytes,  nonceCover,  coverBlob)
      const hiddenBytes = await aesGcmDecrypt(kHiddenBytes, nonceHidden, hiddenBlob)

      const cover  = new TextDecoder('utf-8', { fatal: true }).decode(coverBytes)
      const hidden = new TextDecoder('utf-8', { fatal: true }).decode(hiddenBytes)

      this._lastDecrypted = { cover, hidden }
      delete session.pendingPreKey
      return coverBytes.buffer
    }
  }

  // ── encryptPair ────────────────────────────────────────────────────────

  async encryptPair(cover, hidden) {
    if (!this._peerAPK)
      throw new Error('encryptPair requires peerAPK — receive-only cipher')
    if (typeof cover !== 'string' || typeof hidden !== 'string')
      throw new TypeError('cover and hidden must be strings')
    this._pendingCover  = cover
    this._pendingHidden = hidden
    try {
      const envelope = await this.encrypt(new ArrayBuffer(0))
      return JSON.stringify(envelope)
    } finally {
      this._pendingCover  = null
      this._pendingHidden = null
    }
  }

  // ── decryptPair ────────────────────────────────────────────────────────

  async decryptPair(envelopeStr) {
    const envelope = JSON.parse(envelopeStr)
    if (envelope.type === 3) {
      await this.decryptPreKeyWhisperMessage(envelope.body, 'binary')
    } else {
      await this.decryptWhisperMessage(envelope.body, 'binary')
    }
    const result = this._lastDecrypted
    this._lastDecrypted = null
    if (!result) throw new Error('Decrypt did not produce a pair')
    return result
  }
}

// ─── Internal module loader ───────────────────────────────────────────────
// Cached so we only import once

let _internalCache = null
async function _getInternal() {
  if (!_internalCache) {
    _internalCache = await import(
      '@privacyresearch/libsignal-protocol-typescript/lib/internal'
    )
  }
  return _internalCache
}
