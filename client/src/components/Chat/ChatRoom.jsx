import { useState, useEffect, useRef } from 'react';
import { useAuth } from '../../Context/AuthContext';
import { useToast } from '../../Context/ToastContext';
import Header from '../Shared/Header';
import UserList from './UserList';
import MessageList from './MessageList';
import MessageInput from './MessageInput';
import AddFriendsModal from './AddFriendsModal';
import { receiveFrom, getSignalPublicBundle, getPeerAPK,
  saveDecryptedMessages, loadMessagesForPeer, hasPeerMessages,
} from '../../crypto/anamorphicCrypto';
import { jsonRestore } from '../../crypto/cryptoUtils';

export default function ChatRoom() {
  const { user, logout, token, cryptoReady } = useAuth();
  const { showToast } = useToast();
  const [friends, setFriends]         = useState([]);
  const [messages, setMessages]       = useState([]);
  const [loading, setLoading]         = useState(false);
  const [showKeys, setShowKeys]       = useState(false);
  const [isMobileMenuOpen, setMobile] = useState(false);
  const [showAddFriends, setShowAddFriends] = useState(false);
  const [friendDkey, setFriendDkey]   = useState(null);
  const [fetchingKey, setFetchingKey] = useState(false);
  const [friendSignalBundle, setFriendSignalBundle] = useState(null);
  const [signalStatus, setSignalStatus] = useState('idle');
  const [selectedUser, setSelectedUser] = useState(() => {
    try { const s = sessionStorage.getItem('selectedUser'); return s ? JSON.parse(s) : null; } catch { return null; }
  });
  const wsRef = useRef(null);
  // Tracks peers whose Signal bundle has already been fetched this session.
  // Prevents re-fetching (and popping a fresh pre-key) on every peer re-select.
  const fetchedBundlesRef   = useRef(new Map());  // peerUsername → signal_bundle

  useEffect(() => { loadFriends(); connectWebSocket(); return () => wsRef.current?.close(); }, [token]);
  useEffect(() => {
    if (selectedUser && token) { fetchFriendDkey(selectedUser.username); fetchFriendSignalBundle(selectedUser.username); }
  }, [selectedUser, token]);
  // Load history when peer selected (serves from IndexedDB if already stored)
  // or when Signal session becomes ready (needed for first-time server decrypt)
  useEffect(() => {
    if (selectedUser) loadMessageHistory();
  }, [selectedUser, signalStatus]);

  useEffect(() => {
    const ws = wsRef.current;
    if (!ws) return;
    ws.onmessage = async (event) => {
      try {
        const data = JSON.parse(event.data);
        if (data.type === 'signal_bundle') {
          // Cache so re-selecting this peer never pops another pre-key
          fetchedBundlesRef.current.set(data.target_username, data.signal_bundle);
          setFriendSignalBundle(data.signal_bundle);
          setSignalStatus('ready');
          return;
        }
        if (data.type === 'signal_bundle_not_ready') { setSignalStatus('unavailable'); return; }
        if (data.type !== 'message') return;
        const dataFrom = Number(data.from), dataTo = Number(data.to);
        const meId = Number(user.id), selId = Number(selectedUser?.id);
        if (!((dataFrom===selId&&dataTo===meId)||(dataFrom===meId&&dataTo===selId)) || dataFrom===meId) return;
        const body = jsonRestore(data.body);
        let cover = null, hidden = null, decryptFailed = false;
        try {
          if (body.signalEnvelope) {
            const peer = selectedUser?.username ?? String(dataFrom);
            const r = await receiveFrom(peer, body.signalEnvelope);
            cover = r.cover; hidden = r.hidden;
          }
        } catch (e) { console.error('[ChatRoom/A2] decrypt error:', e); cover = null; hidden = null; decryptFailed = true; }
        const incomingMsg = {
          id: `msg-${data.from}-${data.timestamp}`,
          peer: selectedUser?.username,
          owner_peer: `${user.username}::${selectedUser?.username}`,
          sender_id: dataFrom, sender_name: selectedUser?.username || '?',
          cover, hidden, decryptFailed,
          timestamp: new Date(data.timestamp * 1000).toISOString(), status: 'received',
        };
        // Only save to IndexedDB if decryption succeeded — failed messages
        // are shown in the UI but not persisted so they can retry next session
        if (!decryptFailed)
          saveDecryptedMessages([incomingMsg]).catch(console.error);
        setMessages(prev => [...prev, incomingMsg]);
      } catch (e) { console.error('[ChatRoom/A2] ws:', e); }
    };
  }, [selectedUser, user, cryptoReady, friendSignalBundle]);

  const fetchFriendDkey = async (username) => {
    setFriendDkey(null); setFetchingKey(true);
    try {
      const res = await fetch(`http://localhost:8000/keys/get/${username}`, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) { showToast(`${username} has no keys yet`, 'error'); return; }
      // Store raw pubkey object — getPeerAPK() converts it to {pk0, pk1}
      setFriendDkey(jsonRestore((await res.json()).pubkey));
    } catch { showToast('Failed to fetch friend key', 'error'); }
    finally { setFetchingKey(false); }
  };

  const fetchFriendSignalBundle = (username) => {
    // If we already fetched this peer's bundle, do nothing — reuse the cache
    if (fetchedBundlesRef.current.has(username)) return;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    setSignalStatus('fetching');
    ws.send(JSON.stringify({ type: 'fetch_signal_bundle', target_username: username }));
  };

  const connectWebSocket = () => {
    const ws = new WebSocket(`ws://localhost:8000/ws?token=${token}`);
    ws.onopen = () => {
      showToast('Connected ✓', 'success');
      const username = JSON.parse(localStorage.getItem('user')||'{}')?.username;
      const bundle   = getSignalPublicBundle(username);
      if (bundle) {
        // Only upload the pre-key pool once — on first registration.
        // On every subsequent reconnect the pool is already on the server;
        // re-uploading resets used=False and lets multiple peers reuse the
        // same one-time pre-key, breaking the OPK forward-secrecy guarantee.
        const freshKey = `signal_pool_fresh_${username}`
        const isFresh  = localStorage.getItem(freshKey) === 'true'
        const pool     = isFresh
          ? JSON.parse(localStorage.getItem(`signal_prekey_pool_${username}`) || '[]')
          : []
        ws.send(JSON.stringify({
          type:           'publish_signal_bundle',
          signal_bundle:  bundle,
          prekey_pool:    pool,
          anamorphic_aPK: {},
        }))
        if (isFresh) {
          localStorage.removeItem(freshKey)
          console.log(`[ChatRoom/A2] Signal bundle + ${pool.length} pre-keys published (first time)`)
        } else {
          console.log('[ChatRoom/A2] Signal bundle re-published (pool already on server)')
        }
      }
    };
    ws.onerror = () => showToast('Connection error', 'error');
    ws.onclose = () => console.log('[ChatRoom/A2] WS closed');
    wsRef.current = ws;
  };

  const handleSelectUser = (u) => {
    // If clicking the same peer already open, do nothing — don't wipe the chat
    if (selectedUser?.username === u.username) { setMobile(false); return; }

    setSelectedUser(u);
    setMessages([]);
    // If we already have this peer's bundle cached, restore it immediately
    // instead of fetching again (which would pop a new pre-key from the pool)
    const cached = fetchedBundlesRef.current.get(u.username);
    if (cached) {
      setFriendSignalBundle(cached);
      setSignalStatus('ready');
    } else {
      setFriendSignalBundle(null);
      setSignalStatus('idle');
    }
    sessionStorage.setItem('selectedUser', JSON.stringify(u)); setMobile(false);
  };

  const loadFriends = async () => {
    setLoading(true);
    try { const res = await fetch('http://localhost:8000/friends/list', { headers: { Authorization: `Bearer ${token}` } }); setFriends((await res.json()).friends||[]); }
    catch { showToast('Failed to load friends', 'error'); } finally { setLoading(false); }
  };

  const loadMessageHistory = async () => {
    const peer = selectedUser.username;

    // Step 1: If IndexedDB has messages, show them immediately.
    // This path needs no Signal session — plaintext is already stored.
    const stored = await loadMessagesForPeer(user.username, peer);
    if (stored.length > 0) {
      setMessages(stored);
      return;
    }

    // Step 2: IndexedDB empty — need to decrypt from server.
    // Wait until Signal session is ready, otherwise receiveFrom() will fail
    // and we'd permanently store "[decryption failed]" in IndexedDB.
    if (signalStatus !== 'ready') return;

    try {
      const res = await fetch('http://localhost:8000/messages/history', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ with_user: peer, limit: 50, before_ts: null }),
      });
      const data = await res.json(); const meId = Number(user.id);

      const decrypted = [];
      for (const msg of data.items) {
        const isMine = Number(msg.from) === meId;
        const body   = jsonRestore(msg.body);
        let cover, hidden;
        try {
          if (isMine) {
            cover  = body.sender_plain?.cover  ?? '[sent]';
            hidden = body.sender_plain?.hidden ?? null;
          } else if (body.signalEnvelope) {
            const r = await receiveFrom(peer, body.signalEnvelope);
            cover = r.cover; hidden = r.hidden;
          } else {
            continue; // skip unrecognised format
          }
        } catch (e) {
          console.error('[ChatRoom/A2] history decrypt failed, skipping:', e);
          continue; // skip failed — don't save garbage to IndexedDB
        }
        decrypted.push({
          id: `msg-${msg.from}-${msg.timestamp}`,
          peer, owner_peer: `${user.username}::${peer}`,
          sender_id: Number(msg.from),
          sender_name: isMine ? user.username : peer,
          cover, hidden,
          timestamp: new Date(msg.timestamp * 1000).toISOString(), status: 'sent',
        });
      }

      // Only save successfully decrypted messages to IndexedDB
      if (decrypted.length > 0) await saveDecryptedMessages(decrypted);
      setMessages(decrypted);
    } catch { setMessages([]); }
  };

  const handleSendMessage = (cover, hidden) => {
    const newMsg = {
      id: `msg-${user.id}-${Date.now()}`,
      peer: selectedUser?.username,
      owner_peer: `${user.username}::${selectedUser?.username}`,
      sender_id: Number(user.id), sender_name: user.username,
      cover, hidden, timestamp: new Date().toISOString(), status: 'sent',
    };
    // Save plaintext to IndexedDB immediately
    saveDecryptedMessages([newMsg]).catch(console.error);
    setMessages(prev => [...prev, newMsg]);
  };

  const handleAddFriend = async (friendId) => {
    try { await fetch(`http://localhost:8000/friends/add/${friendId}`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } }); await loadFriends(); setShowAddFriends(false); showToast('Friend added!', 'success'); }
    catch (err) { showToast(err.message||'Failed', 'error'); }
  };

  return (
    <div className="h-screen flex flex-col bg-gray-100">
      <Header user={user} selectedUser={selectedUser} onLogout={logout} onShowKeys={() => setShowKeys(!showKeys)} onMenuToggle={() => setMobile(!isMobileMenuOpen)} onAddFriends={() => setShowAddFriends(true)} />
      <div className="flex flex-1 overflow-hidden">
        <div className={`${isMobileMenuOpen ? 'block' : 'hidden'} md:block md:w-1/4 bg-white border-r`}>
          <UserList users={friends} selectedUser={selectedUser} onSelectUser={handleSelectUser} loading={loading} onAddFriends={() => setShowAddFriends(true)} title="👥 Friends" />
        </div>
        <div className="flex-1 flex flex-col">
          {selectedUser ? (
            <>
              {showKeys && (
                <div className="bg-yellow-50 border-b border-yellow-200 p-4 text-sm space-y-1">
                  <p className="font-bold">Approach 2 — AnamorphicSessionCipher (prototype-faithful)</p>
                  <p className="text-xs">{signalStatus==='ready' ? '🔒 Signal Double Ratchet active' : signalStatus==='fetching' ? '⏳ Fetching Signal bundle...' : '🔄 Signal: initialising...'}</p>
                  <p className="text-xs text-green-700">✓ AES keys/nonces/y0/y1 all derived from ratchet IV via HKDF · Forward secrecy inherited from Double Ratchet</p>
                  <p className="text-xs text-green-700">✓ aPK = {'{'} pk0, pk1 {'}'} only · nonces not transmitted · AES-GCM · no length limit</p>
                </div>
              )}
              <MessageList messages={messages} currentUserId={Number(user.id)} currentUsername={user.username} />
              <MessageInput onSend={handleSendMessage} selectedUser={selectedUser} ws={wsRef.current} friendDkey={friendDkey} fetchingKey={fetchingKey} friendSignalBundle={friendSignalBundle} signalStatus={signalStatus} />
            </>
          ) : (
            <div className="flex-1 flex items-center justify-center text-gray-500">
              <div className="text-center">
                <p className="text-4xl mb-4">🔐</p>
                <p className="text-lg font-semibold mb-2">Approach 2 — AnamorphicSessionCipher</p>
                <p className="text-sm mb-2">Subclasses SessionCipher · AES keys bound to Signal ratchet IV</p>
                <button onClick={() => setShowAddFriends(true)} className="bg-green-600 hover:bg-green-700 text-white px-6 py-2 rounded-lg font-semibold mt-4">➕ Add Friend</button>
              </div>
            </div>
          )}
        </div>
      </div>
      {showAddFriends && <AddFriendsModal onAddFriend={handleAddFriend} onClose={() => setShowAddFriends(false)} />}
    </div>
  );
}
