import { createContext, useContext, useState, useEffect } from 'react';
import { jwtDecode } from 'jwt-decode';
import {
  generateAndDownloadKeys,
  getPublicKeyForUpload,
  clearSessionKeys,
  clearAllSessionData,
} from '../crypto/anamorphicCrypto';

const AuthContext = createContext();

export const AuthProvider = ({ children }) => {
  const [user, setUser]           = useState(null);
  const [token, setToken]         = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError]         = useState(null);
  const [cryptoStatus, setCryptoStatus] = useState('idle');

  useEffect(() => {
    const savedToken = localStorage.getItem('token');
    const savedUser  = localStorage.getItem('user');
    if (savedToken && savedUser) {
      setToken(savedToken);
      setUser(JSON.parse(savedUser));
      setCryptoStatus('needs_key_file');
    }
    setIsLoading(false);
  }, []);

  async function _initKeys(accessToken, username) {
    try {
      const checkRes = await fetch(
        `http://localhost:8000/keys/get/${username}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (checkRes.ok) {
        setCryptoStatus('needs_key_file');
      } else {
        console.log('[AuthContext] Generating new keys...');
        const { signalPublicBundle, preKeyPool } = await generateAndDownloadKeys(username, 512);

        const pubkey = getPublicKeyForUpload();
        if (pubkey) {
          await fetch('http://localhost:8000/keys/upsert', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
            body: JSON.stringify({ pubkey }),
          });
        }
        // Cache Signal public bundle for WS publish on connect
        if (signalPublicBundle) {
          localStorage.setItem(`signal_public_bundle_${username}`, JSON.stringify(signalPublicBundle));
          if (preKeyPool)
            localStorage.setItem(`signal_prekey_pool_${username}`, JSON.stringify(preKeyPool));
        }
        setCryptoStatus('ready');
      }
    } catch (err) {
      console.error('[AuthContext] Key init error:', err);
      setCryptoStatus('needs_key_file');
    }
  }

  const onKeyFileLoaded = async () => {
    try {
      const pubkey = getPublicKeyForUpload();
      if (pubkey && token) {
        await fetch('http://localhost:8000/keys/upsert', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ pubkey }),
        });
      }
    } catch (err) {
      console.error('[AuthContext] Re-upload after file load failed:', err);
    }
    setCryptoStatus('ready');
  };

  const login = async (email, password) => {
    setError(null);
    setIsLoading(true);
    try {
      const username = email.split('@')[0];
      const formData = new FormData();
      formData.append('username', username);
      formData.append('password', password);
      const response = await fetch('http://localhost:8000/auth/login', { method: 'POST', body: formData });
      if (!response.ok) {
        const err = await response.json();
        throw new Error(err.detail || 'Login failed');
      }
      const data       = await response.json();
      const accessToken = data.access_token;
      const decoded    = jwtDecode(accessToken);
      const realUserId = parseInt(decoded.user_id, 10);
      const user = { id: realUserId, email, username, avatar: `https://i.pravatar.cc/150?u=${email}`, created_at: new Date().toISOString() };
      setUser(user);
      setToken(accessToken);
      localStorage.setItem('token', accessToken);
      localStorage.setItem('user', JSON.stringify(user));
      await _initKeys(accessToken, username);
      return user;
    } catch (err) {
      setError(err.message || 'Login failed');
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const register = async (name, email, password) => {
    setError(null);
    setIsLoading(true);
    try {
      const username = email.split('@')[0];
      const response = await fetch(
        `http://localhost:8000/auth/signup?username=${username}&password=${password}`,
        { method: 'POST' }
      );
      if (!response.ok) { const err = await response.json(); throw new Error(err.detail || 'Registration failed'); }
      return await login(email, password);
    } catch (err) {
      setError(err.message || 'Registration failed');
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  const logout = async () => {
    const savedUser = localStorage.getItem('user');
    if (savedUser) {
      try { const u = JSON.parse(savedUser); localStorage.removeItem(`signal_public_bundle_${u.username}`); localStorage.removeItem(`signal_prekey_pool_${u.username}`); localStorage.removeItem(`signal_pool_fresh_${u.username}`); await clearAllSessionData(u.username); } catch {}
    }
    setUser(null); setToken(null); setCryptoStatus('idle');
    localStorage.removeItem('token'); localStorage.removeItem('user');
    clearSessionKeys();
  };

  return (
    <AuthContext.Provider value={{ user, token, isLoading, error, cryptoStatus, cryptoReady: cryptoStatus === 'ready', onKeyFileLoaded, login, register, logout, isAuthenticated: !!token }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) throw new Error('useAuth must be used within AuthProvider');
  return context;
};
