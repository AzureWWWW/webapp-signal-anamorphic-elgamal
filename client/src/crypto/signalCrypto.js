/**
 * signalCrypto.js
 * ─────────────────────────────────────────────────────────────────────────
 * Signal Protocol layer using @privacyresearch/libsignal-protocol-typescript
 *
 * This is a faithful port of the prototype's signal_layer.py (python-axolotl):
 *   - Curve25519 key agreement (via asm.js compiled from C, same as axolotl)
 *   - X3DH key agreement (proper 4-DH: IKa×SPKb, EKa×IKb, EKa×SPKb, EKa×OPKb)
 *   - Double Ratchet with both DH ratchet + symmetric ratchet (full spec)
 *   - PreKeyWhisperMessage / WhisperMessage wire format (protobuf)
 *
 * Usage mirrors SignalClient in signal_layer.py:
 *   generateSignalBundle()         → { publicBundle, privateBundle }
 *   initSignalStore(privateBundle) → SignalStore (in-memory)
 *   wrapWithSignal(store, peer, peerBundle, plaintext)  → ciphertext string
 *   unwrapFromSignal(store, peer, ciphertext)           → plaintext Uint8Array
 */

import {
  KeyHelper,
  SignalProtocolAddress,
  SessionBuilder,
  SessionCipher,
} from '@privacyresearch/libsignal-protocol-typescript'
import { saveRatchetState } from './localStore.js'

// ─── In-memory Signal Protocol Store ─────────────────────────────────────
// Mirrors InMemoryAxolotlStore used in the prototype.
// The library requires an implementation of the StorageType interface.

export class InMemorySignalStore {
  constructor() {
    this._identityKeyPair = undefined
    this._registrationId  = undefined
    this._preKeys         = new Map()   // keyId → KeyPairType
    this._signedPreKeys   = new Map()   // keyId → KeyPairType
    this._sessions        = new Map()   // encodedAddress → SessionRecordType (string)
    this._identities      = new Map()   // identifier → ArrayBuffer (public key)
  }

  // ── Identity ────────────────────────────────────────────────────────────
  async getIdentityKeyPair() {
    return this._identityKeyPair
  }
  async getLocalRegistrationId() {
    return this._registrationId
  }
  async isTrustedIdentity(identifier, identityKey) {
    // Auto-trust on first contact (TOFU), same as the prototype's in-memory store
    const existing = this._identities.get(identifier)
    if (!existing) return true
    return _bufEqual(existing, identityKey)
  }
  async saveIdentity(encodedAddress, publicKey) {
    const identifier = encodedAddress.split('.')[0]
    const existing   = this._identities.get(identifier)
    this._identities.set(identifier, publicKey)
    return !!existing && !_bufEqual(existing, publicKey)
  }

  // ── PreKeys ─────────────────────────────────────────────────────────────
  async loadPreKey(keyId) {
    return this._preKeys.get(String(keyId))
  }
  async storePreKey(keyId, keyPair) {
    this._preKeys.set(String(keyId), keyPair)
  }
  async removePreKey(keyId) {
    this._preKeys.delete(String(keyId))
  }

  // ── Signed PreKeys ───────────────────────────────────────────────────────
  async loadSignedPreKey(keyId) {
    return this._signedPreKeys.get(String(keyId))
  }
  async storeSignedPreKey(keyId, keyPair) {
    this._signedPreKeys.set(String(keyId), keyPair)
  }
  async removeSignedPreKey(keyId) {
    this._signedPreKeys.delete(String(keyId))
  }

  // ── Sessions ─────────────────────────────────────────────────────────────
  async loadSession(encodedAddress) {
    return this._sessions.get(encodedAddress)
  }
  async storeSession(encodedAddress, record) {
    this._sessions.set(encodedAddress, record)
    // Persist ratchet state to IndexedDB after every session update
    // so the chain survives page reload. The username is set by setUsername().
    if (this._username) {
      saveRatchetState(this._username, this.serialise()).catch(e =>
        console.error('[SignalStore] Failed to persist ratchet state:', e)
      )
    }
  }

  // ── Username (needed to key the IndexedDB save) ───────────────────────
  setUsername(username) { this._username = username }

  // ── Serialise / restore (for key-file persistence) ────────────────────
  serialise() {
    const ab2b64 = (ab) => {
      if (!ab) return null
      return btoa(String.fromCharCode(...new Uint8Array(ab)))
    }
    const kp2obj = (kp) => kp ? { pubKey: ab2b64(kp.pubKey), privKey: ab2b64(kp.privKey) } : null

    return {
      identityKeyPair: kp2obj(this._identityKeyPair),
      registrationId:  this._registrationId,
      preKeys:         Object.fromEntries([...this._preKeys].map(([k, v]) => [k, kp2obj(v)])),
      signedPreKeys:   Object.fromEntries([...this._signedPreKeys].map(([k, v]) => [k, kp2obj(v)])),
      sessions:        Object.fromEntries(this._sessions),
      identities:      Object.fromEntries([...this._identities].map(([k, v]) => [k, ab2b64(v)])),
    }
  }

  static restore(data) {
    const b642ab = (b64) => {
      if (!b64) return undefined
      const bin = atob(b64)
      const arr = new Uint8Array(bin.length)
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
      return arr.buffer
    }
    const obj2kp = (obj) => obj ? { pubKey: b642ab(obj.pubKey), privKey: b642ab(obj.privKey) } : undefined

    const store = new InMemorySignalStore()
    store._identityKeyPair = obj2kp(data.identityKeyPair)
    store._registrationId  = data.registrationId
    store._preKeys         = new Map(Object.entries(data.preKeys || {}).map(([k, v]) => [k, obj2kp(v)]))
    store._signedPreKeys   = new Map(Object.entries(data.signedPreKeys || {}).map(([k, v]) => [k, obj2kp(v)]))
    store._sessions        = new Map(Object.entries(data.sessions || {}))
    store._identities      = new Map(Object.entries(data.identities || {}).map(([k, v]) => [k, b642ab(v)]))
    return store
  }
}

function _bufEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false
  const va = new Uint8Array(a)
  const vb = new Uint8Array(b)
  for (let i = 0; i < va.length; i++) if (va[i] !== vb[i]) return false
  return true
}

// ─── Bundle generation ────────────────────────────────────────────────────
// Mirrors SignalClient.__init__ + publish_bundle() in signal_layer.py

const SIGNED_KEY_ID = 1
const DEVICE_ID     = 1
const PRE_KEY_POOL  = 20   // one-time pre-keys generated per registration

/**
 * generateSignalBundle(poolSize?)
 * Generates identity keys, registration ID, a signed pre-key, and a pool
 * of one-time pre-keys. Each peer that fetches our bundle gets one unique
 * pre-key popped from the pool, so X3DH produces independent shared secrets.
 *
 * Returns:
 *   publicBundle  — base bundle without preKey (server attaches one per fetch)
 *   preKeyPool    — [ { keyId, publicKey }, ... ] uploaded to server pool
 *   store         — in-memory store holding all private key material
 */
export async function generateSignalBundle(poolSize = PRE_KEY_POOL) {
  const store = new InMemorySignalStore()

  // Identity key pair + registration ID
  const identityKeyPair = await KeyHelper.generateIdentityKeyPair()
  const registrationId  = KeyHelper.generateRegistrationId()
  store._identityKeyPair = identityKeyPair
  store._registrationId  = registrationId

  // Signed pre-key
  const signedPreKey = await KeyHelper.generateSignedPreKey(identityKeyPair, SIGNED_KEY_ID)
  await store.storeSignedPreKey(signedPreKey.keyId, signedPreKey.keyPair)

  // Pool of one-time pre-keys
  const preKeyPool = []
  for (let i = 1; i <= poolSize; i++) {
    const preKey = await KeyHelper.generatePreKey(i)
    await store.storePreKey(preKey.keyId, preKey.keyPair)
    preKeyPool.push({
      keyId:     preKey.keyId,
      publicKey: _ab2hex(preKey.keyPair.pubKey),
    })
  }

  // Base bundle — no preKey field; server attaches a unique one per fetch request
  const publicBundle = {
    registrationId,
    identityKey:   _ab2hex(identityKeyPair.pubKey),
    signedPreKey: {
      keyId:     signedPreKey.keyId,
      publicKey: _ab2hex(signedPreKey.keyPair.pubKey),
      signature: _ab2hex(signedPreKey.signature),
    },
  }

  return { publicBundle, preKeyPool, store }
}

// ─── Session management ───────────────────────────────────────────────────

/**
 * buildSenderSession(store, peer, peerPublicBundle)
 * Alice side: process Bob's pre-key bundle to establish a session.
 * Mirrors SessionBuilder.processPreKeyBundle() in signal_layer.py.
 */
export async function buildSenderSession(store, peer, peerPublicBundle) {
  const address        = new SignalProtocolAddress(peer, DEVICE_ID)
  const sessionBuilder = new SessionBuilder(store, address)

  // DeviceType expected by processPreKey
  const device = {
    registrationId: peerPublicBundle.registrationId,
    identityKey:    _hex2ab(peerPublicBundle.identityKey),
    signedPreKey: {
      keyId:     peerPublicBundle.signedPreKey.keyId,
      publicKey: _hex2ab(peerPublicBundle.signedPreKey.publicKey),
      signature: _hex2ab(peerPublicBundle.signedPreKey.signature),
    },
    preKey: peerPublicBundle.preKey ? {
      keyId:     peerPublicBundle.preKey.keyId,
      publicKey: _hex2ab(peerPublicBundle.preKey.publicKey),
    } : undefined,
  }

  await sessionBuilder.processPreKey(device)
}

// ─── Encrypt / Decrypt ────────────────────────────────────────────────────

/**
 * signalEncrypt(store, peer, plaintext: Uint8Array) → string
 * Mirrors SessionCipher.encrypt() in signal_layer.py.
 * Returns a JSON string: { type, body } where body is base64.
 */
export async function signalEncrypt(store, peer, plaintext) {
  const address      = new SignalProtocolAddress(peer, DEVICE_ID)
  const cipher       = new SessionCipher(store, address)
  const ciphertext   = await cipher.encrypt(plaintext.buffer)
  // ciphertext.type: 3 = PreKeyWhisperMessage, 1 = WhisperMessage
  return JSON.stringify({ type: ciphertext.type, body: ciphertext.body })
}

/**
 * signalDecrypt(store, peer, envelopeStr: string) → Uint8Array
 * Mirrors SessionCipher.decrypt() in signal_layer.py.
 */
export async function signalDecrypt(store, peer, envelopeStr) {
  const address  = new SignalProtocolAddress(peer, DEVICE_ID)
  const cipher   = new SessionCipher(store, address)
  const envelope = JSON.parse(envelopeStr)

  let plaintext
  if (envelope.type === 3) {
    // PreKeyWhisperMessage — also completes the Bob-side session setup
    plaintext = await cipher.decryptPreKeyWhisperMessage(envelope.body, 'binary')
  } else {
    // WhisperMessage — normal Double Ratchet message
    plaintext = await cipher.decryptWhisperMessage(envelope.body, 'binary')
  }
  return new Uint8Array(plaintext)
}

// ─── Hex helpers ──────────────────────────────────────────────────────────

function _ab2hex(ab) {
  return Array.from(new Uint8Array(ab))
    .map(b => b.toString(16).padStart(2, '0')).join('')
}

function _hex2ab(hex) {
  const arr = new Uint8Array(hex.length / 2)
  for (let i = 0; i < arr.length; i++)
    arr[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return arr.buffer
}

// ─── Module-level store (one per session) ─────────────────────────────────
// Mirrors the Client.session field in CLI/client.py — one AnamorphicSession
// (and thus one SignalClient) per logged-in user.

let _myStore = null   // InMemorySignalStore for the current user

export function getMyStore()      { return _myStore }
export function setMyStore(store) { _myStore = store }
export function clearMyStore()    { _myStore = null }
