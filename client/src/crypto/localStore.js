/**
 * localStore.js
 * ─────────────────────────────────────────────────────────────────────────
 * IndexedDB persistence layer for the anamorphic chat app.
 *
 * Two object stores:
 *
 *   signal_state  — one row per user; holds the full serialised
 *                   InMemorySignalStore (identity keys, pre-keys, all
 *                   ratchet session records). Updated after every
 *                   encrypt/decrypt so ratchet state survives page reload.
 *
 *   chat_messages — one row per message; holds the decrypted plaintext
 *                   (cover + hidden) so we never re-run the ratchet on
 *                   stored ciphertexts. Keyed by message id.
 *
 * Exported functions use descriptive names that describe what they do
 * rather than the underlying storage mechanism.
 */

const DB_NAME    = 'anamorphic_chat'
const DB_VERSION = 2

// ─── Open / initialise ────────────────────────────────────────────────────

let _db = null

async function openDatabase() {
  if (_db) return _db
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)

    req.onupgradeneeded = (event) => {
      const db = event.target.result

      // Signal ratchet state — keyed by username
      if (!db.objectStoreNames.contains('signal_state')) {
        db.createObjectStore('signal_state', { keyPath: 'username' })
      }

      // Decrypted message plaintext — keyed by message id
      // owner_peer is a composite "owner::peer" string so multiple logged-in
      // users on the same device/origin don't share each other's messages.
      if (!db.objectStoreNames.contains('chat_messages')) {
        const msgStore = db.createObjectStore('chat_messages', { keyPath: 'id' })
        msgStore.createIndex('by_owner_peer', 'owner_peer', { unique: false })
        msgStore.createIndex('by_timestamp',  'timestamp',  { unique: false })
      } else {
        // Migrate v1 → v2: add owner_peer index if missing
        const msgStore = event.target.transaction.objectStore('chat_messages')
        if (!msgStore.indexNames.contains('by_owner_peer')) {
          msgStore.createIndex('by_owner_peer', 'owner_peer', { unique: false })
        }
      }
    }

    req.onsuccess = (e) => { _db = e.target.result; resolve(_db) }
    req.onerror   = (e) => reject(e.target.error)
  })
}

// ─── Signal ratchet state ─────────────────────────────────────────────────

/**
 * saveRatchetState(username, serialisedStore)
 * Persist the full Signal store after every encrypt/decrypt.
 * Call this any time the ratchet advances.
 */
export async function saveRatchetState(username, serialisedStore) {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const tx   = db.transaction('signal_state', 'readwrite')
    const store = tx.objectStore('signal_state')
    store.put({ username, store: serialisedStore, saved_at: Date.now() })
    tx.oncomplete = resolve
    tx.onerror    = (e) => reject(e.target.error)
  })
}

/**
 * loadRatchetState(username)
 * Retrieve the last saved Signal store for this user.
 * Returns the serialised store object, or null if not found.
 */
export async function loadRatchetState(username) {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const tx    = db.transaction('signal_state', 'readonly')
    const store = tx.objectStore('signal_state')
    const req   = store.get(username)
    req.onsuccess = (e) => resolve(e.target.result?.store ?? null)
    req.onerror   = (e) => reject(e.target.error)
  })
}

/**
 * clearRatchetState(username)
 * Delete the saved ratchet state (on logout or key reset).
 */
export async function clearRatchetState(username) {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const tx   = db.transaction('signal_state', 'readwrite')
    const store = tx.objectStore('signal_state')
    store.delete(username)
    tx.oncomplete = resolve
    tx.onerror    = (e) => reject(e.target.error)
  })
}

// ─── Decrypted message plaintext ──────────────────────────────────────────

/**
 * saveDecryptedMessage(msg)
 * Store a decrypted message so it can be displayed without re-running
 * the ratchet. Call this immediately after successful decryption.
 *
 * msg shape: { id, peer, sender_id, sender_name, cover, hidden, timestamp, status }
 */
export async function saveDecryptedMessage(msg) {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const tx   = db.transaction('chat_messages', 'readwrite')
    const store = tx.objectStore('chat_messages')
    store.put(msg)
    tx.oncomplete = resolve
    tx.onerror    = (e) => reject(e.target.error)
  })
}

/**
 * saveDecryptedMessages(msgs)
 * Bulk-save an array of decrypted messages in one transaction.
 */
export async function saveDecryptedMessages(msgs) {
  if (!msgs.length) return
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const tx   = db.transaction('chat_messages', 'readwrite')
    const store = tx.objectStore('chat_messages')
    msgs.forEach(msg => store.put(msg))
    tx.oncomplete = resolve
    tx.onerror    = (e) => reject(e.target.error)
  })
}

/**
 * loadMessagesForPeer(owner, peer)
 * Load all stored plaintext messages for a given peer belonging to `owner`.
 * The owner parameter prevents tabs for different users on the same device
 * from reading each other's messages.
 */
export async function loadMessagesForPeer(owner, peer) {
  const db        = await openDatabase()
  const ownerPeer = `${owner}::${peer}`
  return new Promise((resolve, reject) => {
    const tx    = db.transaction('chat_messages', 'readonly')
    const index = tx.objectStore('chat_messages').index('by_owner_peer')
    const req   = index.getAll(ownerPeer)
    req.onsuccess = (e) => {
      const msgs = e.target.result ?? []
      msgs.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))
      resolve(msgs)
    }
    req.onerror = (e) => reject(e.target.error)
  })
}

/**
 * hasPeerMessages(owner, peer)
 * Returns true if we have any stored messages for this peer belonging to owner.
 */
export async function hasPeerMessages(owner, peer) {
  const db        = await openDatabase()
  const ownerPeer = `${owner}::${peer}`
  return new Promise((resolve, reject) => {
    const tx    = db.transaction('chat_messages', 'readonly')
    const index = tx.objectStore('chat_messages').index('by_owner_peer')
    const req   = index.count(ownerPeer)
    req.onsuccess = (e) => resolve(e.target.result > 0)
    req.onerror   = (e) => reject(e.target.error)
  })
}

/**
 * clearMessagesForPeer(owner, peer)
 * Delete all stored messages for a peer belonging to owner.
 */
export async function clearMessagesForPeer(owner, peer) {
  const db        = await openDatabase()
  const ownerPeer = `${owner}::${peer}`
  return new Promise((resolve, reject) => {
    const tx    = db.transaction('chat_messages', 'readwrite')
    const index = tx.objectStore('chat_messages').index('by_owner_peer')
    const req   = index.openCursor(ownerPeer)
    req.onsuccess = (e) => {
      const cursor = e.target.result
      if (cursor) { cursor.delete(); cursor.continue() }
    }
    tx.oncomplete = resolve
    tx.onerror    = (e) => reject(e.target.error)
  })
}

/**
 * clearAllLocalData()
 * Wipe everything — call on logout.
 */
export async function clearAllLocalData() {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['signal_state', 'chat_messages'], 'readwrite')
    tx.objectStore('signal_state').clear()
    tx.objectStore('chat_messages').clear()
    tx.oncomplete = resolve
    tx.onerror    = (e) => reject(e.target.error)
  })
}
