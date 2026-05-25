import { useState } from 'react';
import { useToast } from '../../Context/ToastContext';
import { sendTo, getSignalPublicBundle, getPeerAPK, getSessionKeys } from '../../crypto/anamorphicCrypto';
import { jsonSafe } from '../../crypto/cryptoUtils';

export default function MessageInput({ onSend, selectedUser, ws, friendDkey, fetchingKey, friendSignalBundle, signalStatus }) {
  const [coverMsg, setCoverMsg]   = useState('');
  const [hiddenMsg, setHiddenMsg] = useState('');
  const [isSending, setIsSending] = useState(false);
  const { showToast } = useToast();

  const isReady     = !fetchingKey && !!friendDkey;
  const signalReady = signalStatus === 'ready' && !!friendSignalBundle;
  const hasHidden   = hiddenMsg.trim().length > 0;

  const handleSubmit = async (e) => {
    e?.preventDefault();
    if (!coverMsg.trim()) { showToast('Cover message is required', 'error'); return; }
    if (!hiddenMsg.trim()) { showToast('Hidden message is required', 'error'); return; }
    if (!selectedUser || !ws || ws.readyState !== WebSocket.OPEN) { showToast('Not connected', 'error'); return; }
    if (!isReady) { showToast('Friend key not available', 'error'); return; }
    if (!signalReady) { showToast('Signal session not ready yet', 'error'); return; }

    setIsSending(true);
    try {
      const peer    = selectedUser.username;
      // peerAPK = {pk0, pk1} from the server's stored pubkey (matches prototype's aPK)
      const peerAPK = getPeerAPK(friendDkey);

      const envelopeStr = await sendTo(peer, friendSignalBundle, peerAPK, coverMsg, hiddenMsg);

      const body = jsonSafe({
        signalEnvelope: envelopeStr,
        sender_plain:   { cover: coverMsg, hidden: hiddenMsg },
        format:         'signal+anamorphic-faithful',
      });

      ws.send(JSON.stringify({ type: 'ciphertext', to: peer, body }));
      onSend(coverMsg, hiddenMsg);
      setCoverMsg(''); setHiddenMsg('');
      console.log('[MessageInput/A2] Sent via AnamorphicSessionCipher (ratchet-IV-bound) ✓');
    } catch (err) {
      console.error('[MessageInput/A2]', err);
      showToast(err.message || 'Failed to send', 'error');
    } finally {
      setIsSending(false);
    }
  };

  const handleKey = (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSubmit(); } };

  return (
    <div className="bg-white border-t border-gray-200 p-4">
      {isReady && (
        <div className={`mb-3 px-3 py-2 rounded-lg text-xs border ${signalReady ? 'bg-green-50 border-green-200 text-green-700' : signalStatus === 'fetching' ? 'bg-blue-50 border-blue-200 text-blue-700' : 'bg-orange-50 border-orange-200 text-orange-700'}`}>
          {signalReady
            ? '🔒 Signal Double Ratchet → AnamorphicSessionCipher (AES keys + nonces + y bound to ratchet IV)'
            : signalStatus === 'fetching' ? '⏳ Establishing Signal session...'
            : '⚠️ Signal session required for this approach'}
        </div>
      )}
      {!isReady && (
        <div className="mb-3 px-3 py-2 bg-yellow-50 border border-yellow-200 rounded-lg text-xs text-yellow-700">
          {fetchingKey ? '⏳ Loading friend key...' : "⚠️ Friend has no encryption keys yet"}
        </div>
      )}
      <div className="space-y-3">
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">💬 Cover Message <span className="text-gray-400 font-normal">(visible to coercer)</span></label>
          <textarea rows={2} value={coverMsg} onChange={e => setCoverMsg(e.target.value)} onKeyPress={handleKey}
            placeholder="Ordinary-looking message — any length..." disabled={isSending || !isReady}
            className="w-full border-2 border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:border-blue-500 disabled:bg-gray-50 resize-none" />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">🔐 Hidden Message <span className="text-gray-400 font-normal">(anamorphic channel)</span></label>
          <textarea rows={2} value={hiddenMsg} onChange={e => setHiddenMsg(e.target.value)} onKeyPress={handleKey}
            placeholder="Secret message — any length..." disabled={isSending || !isReady}
            className={`w-full border-2 rounded-lg px-3 py-2 focus:outline-none disabled:bg-gray-50 resize-none ${hasHidden ? 'border-purple-400 focus:border-purple-600' : 'border-gray-200 focus:border-gray-400'}`} />
          <p className="text-xs text-gray-400 mt-1">🔒🔒 AES keys encrypted by ElGamal (ratchet-bound y) · AES-GCM encrypts messages · nonces re-derived on decrypt</p>
        </div>
        <button onClick={handleSubmit} disabled={isSending || !coverMsg.trim() || !hiddenMsg.trim() || !isReady || !signalReady}
          className="w-full bg-green-600 hover:bg-green-700 text-white font-bold py-2 rounded-lg transition disabled:opacity-50 disabled:cursor-not-allowed">
          {isSending
            ? <span className="flex items-center justify-center gap-2"><span className="inline-block w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />Encrypting...</span>
            : '🔒 AnamorphicSessionCipher Encrypt & Send'}
        </button>
      </div>
    </div>
  );
}
