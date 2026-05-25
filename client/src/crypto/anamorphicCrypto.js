/**
 * anamorphicCrypto.js — Approach 2: Hybrid Anamorphic (prototype-faithful)
 * Mirrors anamorphic_layer.py + anamorphic_session_cipher.py exactly.
 *
 * Key design (all matching prototype):
 *   - aPK = { pk0, pk1 } only (no sk1/aux mixed in)
 *   - dkey = { sk1 }
 *   - AES keys/nonces/y0/y1 all derived from Signal ratchet IV via HKDF
 *   - Nonces NOT transmitted (re-derived on both sides)
 *   - Forward secrecy of AES+ElGamal inherited from Double Ratchet
 */

import {
  SignalProtocolAddress,
  SessionBuilder,
} from '@privacyresearch/libsignal-protocol-typescript'

import { InMemorySignalStore, generateSignalBundle, getMyStore, setMyStore, clearMyStore } from './signalCrypto.js'
import {
  saveRatchetState, loadRatchetState, clearRatchetState,
  saveDecryptedMessages, loadMessagesForPeer, hasPeerMessages, clearAllLocalData,
} from './localStore.js'

export { saveDecryptedMessages, loadMessagesForPeer, hasPeerMessages }
import { AnamorphicSessionCipher } from './AnamorphicSessionCipher.js'
import { powMod, randomBigIntInRange, generatePrime, jsonSafe, jsonRestore } from './cryptoUtils.js'

export { getMyStore }

// ─── State ────────────────────────────────────────────────────────────────

let _sessionKeys       = null   // { aSK, dkey, aPK }
let _anamorphicSession = null   // AnamorphicSession

export function getSessionKeys()       { return _sessionKeys }
export function getAnamorphicSession() { return _anamorphicSession }
export function clearSessionKeys() { _sessionKeys = null; _anamorphicSession = null; clearMyStore() }

export async function clearAllSessionData(username) {
  clearSessionKeys()
  if (username) await clearRatchetState(username)
  await clearAllLocalData()
}

// ─── ElGamal KeyGen ───────────────────────────────────────────────────────

async function elGamalKeyGen(lambdaBits) {
  const p = await generatePrime(lambdaBits)
  const g = 2n
  const x = randomBigIntInRange(2n, p - 2n)
  const h = powMod(g, x, p)
  return { PK: { p, g, h }, SK: { x, p } }
}

// ─── AnamorphicSession (mirrors anamorphic_layer.AnamorphicSession) ───────

class AnamorphicSession {
  constructor(name, store, aSK, dkey, aPK) {
    this.name  = name
    this.store = store
    this.aSK   = aSK
    this.dkey  = dkey
    this.aPK   = aPK
    this._peerAPKs = new Map()
    this._ciphers  = new Map()
  }

  provisionPeer(peer, peerAPK) {
    this._peerAPKs.set(peer, peerAPK)
    this._ciphers.delete(peer)
  }

  hasPeerAPK(peer)   { return this._peerAPKs.has(peer) }

  async hasSession(peer) {
    return !!(await this.store.loadSession(`${peer}.1`))
  }

  async startSignalSession(peer, deviceType) {
    // Guard: never overwrite an existing session — that would corrupt the
    // Double Ratchet state and break decryption of all future messages
    if (await this.hasSession(peer)) {
      console.warn(`[AnamorphicSession] startSignalSession called for ${peer} but session already exists — skipping`)
      return
    }
    const address = new SignalProtocolAddress(peer, 1)
    const builder = new SessionBuilder(this.store, address)
    await builder.processPreKey(deviceType)
  }

  _getCipher(peer, requireAPK) {
    const cached = this._ciphers.get(peer)
    if (cached && (!requireAPK || cached._peerAPK)) return cached
    const peerAPK = this._peerAPKs.get(peer) ?? null
    if (requireAPK && !peerAPK)
      throw new Error(`No aPK for peer "${peer}" — call provisionPeer() first`)
    const address = new SignalProtocolAddress(peer, 1)
    const cipher  = new AnamorphicSessionCipher(this.store, address, this.aSK, this.dkey, peerAPK)
    this._ciphers.set(peer, cipher)
    return cipher
  }

  async sendTo(peer, cover, hidden) {
    return this._getCipher(peer, true).encryptPair(cover, hidden)
  }

  async receiveFrom(peer, envelopeStr) {
    return this._getCipher(peer, false).decryptPair(envelopeStr)
  }
}

// ─── Key generation ───────────────────────────────────────────────────────

export async function AnamorphicKeyGen(lambdaBits = 2048) {
  console.log(`[crypto/A2] Generating ElGamal keypair 1/2 (${lambdaBits}-bit)...`)
  const { PK: pk0, SK: sk0 } = await elGamalKeyGen(lambdaBits)
  console.log(`[crypto/A2] Generating ElGamal keypair 2/2 (${lambdaBits}-bit)...`)
  const { PK: pk1, SK: sk1 } = await elGamalKeyGen(lambdaBits)
  return {
    aSK:  sk0,
    dkey: { sk1 },
    aPK:  { pk0, pk1 },   // public only — matches prototype
  }
}

// ─── Signal bundle helpers ────────────────────────────────────────────────

function _ab2hex(ab) { return Array.from(new Uint8Array(ab)).map(b => b.toString(16).padStart(2,'0')).join('') }
function _hex2ab(hex) { const a = new Uint8Array(hex.length/2); for(let i=0;i<a.length;i++) a[i]=parseInt(hex.slice(i*2,i*2+2),16); return a.buffer }

// generateSignalBundle imported from signalCrypto.js

export function signalBundleToDeviceType(b) {
  return {
    registrationId: b.registrationId,
    identityKey:    _hex2ab(b.identityKey),
    signedPreKey:   { keyId: b.signedPreKey.keyId, publicKey: _hex2ab(b.signedPreKey.publicKey), signature: _hex2ab(b.signedPreKey.signature) },
    preKey:         b.preKey ? { keyId: b.preKey.keyId, publicKey: _hex2ab(b.preKey.publicKey) } : undefined,
  }
}

// ─── High-level send / receive ────────────────────────────────────────────

export async function sendTo(peer, peerSignalBundle, peerAPK, cover, hidden) {
  const session = _anamorphicSession
  if (!session) throw new Error('No anamorphic session — load key file first')
  if (!(await session.hasSession(peer)))
    await session.startSignalSession(peer, signalBundleToDeviceType(peerSignalBundle))
  if (!session.hasPeerAPK(peer))
    session.provisionPeer(peer, peerAPK)
  return session.sendTo(peer, cover, hidden)
}

export async function receiveFrom(peer, envelopeStr) {
  const session = _anamorphicSession
  if (!session) throw new Error('No anamorphic session — load key file first')
  return session.receiveFrom(peer, envelopeStr)
}

// ─── Key file helpers ─────────────────────────────────────────────────────

export async function generateAndDownloadKeys(username, lambdaBits = 2048) {
  const { aSK, dkey, aPK } = await AnamorphicKeyGen(lambdaBits)
  _sessionKeys = { aSK, dkey, aPK }

  console.log('[crypto/A2] Generating Signal bundle + pre-key pool (Curve25519)...')
  // generateSignalBundle now returns publicBundle (no preKey), preKeyPool[], store
  const { publicBundle, preKeyPool, store } = await generateSignalBundle()
  store.setUsername(username)   // enables automatic IndexedDB persistence on storeSession
  setMyStore(store)
  _anamorphicSession = new AnamorphicSession(username, store, aSK, dkey, aPK)

  const fileContent = JSON.stringify({
    username, created_at: new Date().toISOString(), approach: 'hybrid-anamorphic-faithful',
    aSK: jsonSafe(aSK), dkey: jsonSafe(dkey), aPK: jsonSafe(aPK),
    signalStore: store.serialise(),
    signalPublicBundle: publicBundle,
    // preKeyPool private keys are in the store; public halves go to server
  }, null, 2)

  const blob = new Blob([fileContent], { type: 'application/json' })
  const url  = URL.createObjectURL(blob)
  const a    = document.createElement('a')
  a.href = url; a.download = `${username}_keys.json`
  document.body.appendChild(a); a.click(); document.body.removeChild(a); URL.revokeObjectURL(url)

  // Store both publicBundle and preKeyPool for WS publish on connect
  localStorage.setItem(`signal_public_bundle_${username}`, JSON.stringify(publicBundle))
  localStorage.setItem(`signal_prekey_pool_${username}`,   JSON.stringify(preKeyPool))
  localStorage.setItem(`signal_pool_fresh_${username}`,    'true')  // cleared after first WS publish
  return { aSK, dkey, aPK, signalPublicBundle: publicBundle, preKeyPool }
}

export async function loadKeysFromFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = async (e) => {
      try {
        const parsed = JSON.parse(e.target.result)
        const aSK  = jsonRestore(parsed.aSK)
        const dkey = jsonRestore(parsed.dkey)
        const aPK  = jsonRestore(parsed.aPK)
        if (!aSK?.x || !dkey?.sk1 || !aPK?.pk0) throw new Error('Invalid key file structure')
        _sessionKeys = { aSK, dkey, aPK }
        // Prefer the IndexedDB ratchet state — it's more up-to-date than the
        // key file (which was only saved at registration time). The key file
        // is the fallback for first load or after clearing local data.
        const savedState = await loadRatchetState(parsed.username)
        const storeData  = savedState ?? parsed.signalStore ?? null
        const store      = storeData
          ? InMemorySignalStore.restore(storeData)
          : new InMemorySignalStore()
        store.setUsername(parsed.username)  // enables automatic persistence
        setMyStore(store)
        _anamorphicSession = new AnamorphicSession(parsed.username, store, aSK, dkey, aPK)
        if (savedState) console.log('[crypto/A2] Ratchet state restored from IndexedDB ✓')
        if (parsed.signalPublicBundle && parsed.username)
          localStorage.setItem(`signal_public_bundle_${parsed.username}`, JSON.stringify(parsed.signalPublicBundle))
        console.log('[crypto/A2] Keys loaded ✓')
        resolve({ aSK, dkey, aPK })
      } catch (err) { reject(new Error('Invalid key file: ' + err.message)) }
    }
    reader.onerror = () => reject(new Error('Failed to read file'))
    reader.readAsText(file)
  })
}

// aPK = {pk0, pk1} only — matches prototype's public_anamorphic()
export function getPublicKeyForUpload() {
  if (!_sessionKeys) return null
  return jsonSafe(_sessionKeys.aPK)
}

export function getSignalPublicBundle(username) {
  const s = username ? localStorage.getItem(`signal_public_bundle_${username}`) : null
  return s ? JSON.parse(s) : null
}

export function getPeerAPK(serverPubkey) { return jsonRestore(serverPubkey) }
