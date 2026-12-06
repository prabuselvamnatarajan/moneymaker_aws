import React, { useState, useEffect } from 'react';
import { api } from '../api';
import { Broker, ExternalBroker } from '../types';
import { getUpstoxOAuthStartUrl } from '../utils/upstoxOAuth';
import {
  getDefaultCredentialRows, getKiteRedirectUrl, authStatusOf, formatCash,
  brokerLoginFromMessage, brokerLoginResultText, BrokerLoginResult,
} from '../utils/brokerConnect';
import ConnectBrokerWizard from './ConnectBrokerWizard';
import type { BrokerTestResult } from '../types';
import { 
  Globe, Plus, Loader2, Landmark, CheckCircle2, ShieldAlert, 
  Trash2, Save, ExternalLink, Key, Eye, EyeOff, RefreshCw, Info, Settings, X, Plug
} from 'lucide-react';

type CredentialRowValue = { key: string; value: string; isSecret?: boolean; saved?: boolean };

const looksSecret = (key: string) => /secret|token|password|totp|key/i.test(key);

/** Rows for the edit form. Secrets come back blank from the server; `saved` says one is stored. */
function credentialRowsOf(broker: Broker): CredentialRowValue[] {
  const saved = broker.secrets_set || [];
  return Object.entries(broker.credentials || {}).map(([key, value]) => ({
    key,
    value: value == null ? '' : String(value),
    isSecret: saved.includes(key) || looksSecret(key),
    saved: saved.includes(key),
  }));
}

export default function BrokersListView({ loginResult = null }: { loginResult?: BrokerLoginResult | null } = {}) {
  const [brokers, setBrokers] = useState<Broker[]>([]);
  const [externalBrokerIds, setExternalBrokerIds] = useState<ExternalBroker[]>([]);
  const [loading, setLoading] = useState(true);
  const [currentUserId, setCurrentUserId] = useState<string>('');
  const [isAdmin, setIsAdmin] = useState(false);
  
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  
  // Selection & Form State
  const [selectedBroker, setSelectedBroker] = useState<Broker | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  // Form Fields for Broker
  const [brokerName, setBrokerName] = useState('');
  const [selectedPlatform, setSelectedPlatform] = useState('upstox');
  const [credentialRows, setCredentialRows] = useState<CredentialRowValue[]>([]);
  const [showWizard, setShowWizard] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<BrokerTestResult | null>(null);

  // Admin Section State for ExternalBrokerIds
  const [newExtBrokerId, setNewExtBrokerId] = useState('');
  const [submittingExt, setSubmittingExt] = useState(false);

  // Keep a ref of selectedBroker to avoid stale closures in event listeners
  const selectedBrokerRef = React.useRef(selectedBroker);
  useEffect(() => {
    selectedBrokerRef.current = selectedBroker;
  }, [selectedBroker]);

  const fetchUserAndBrokers = async (silent = false) => {
    try {
      if (!silent) setLoading(true);
      setError(null);
      
      // Fetch user profile to check admin rights
      const meRes = await api.auth.getMe();
      if (meRes?.data) {
        setCurrentUserId(meRes.data._id);
        const roles = meRes.data.roles || [];
        const userIsAdmin = roles.some((role: any) => role.name === 'admin');
        setIsAdmin(userIsAdmin);
      }

      // Fetch brokers list
      const res = await api.brokers.list();
      setBrokers(res.items);

      // Keep selectedBroker state updated if it is currently open
      const currentSelected = selectedBrokerRef.current;
      if (currentSelected) {
        const updated = res.items.find((b: Broker) => b._id === currentSelected._id);
        if (updated) {
          setSelectedBroker(updated);
          // And also update fields to match
          setBrokerName(updated.name);
          setSelectedPlatform(updated.external_broker_id || 'upstox');
          setCredentialRows(credentialRowsOf(updated));
        }
      }

      // Fetch external broker list for dropdown
      const extRes = await api.externalBrokers.list();
      setExternalBrokerIds(extRes.items);
    } catch (err: any) {
      setError(err.message || 'Failed to fetch brokers data');
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    const showLoginResult = (r: BrokerLoginResult) => {
      if (r.ok) {
        setError(null);
        setSuccessMsg(brokerLoginResultText(r));
        setTimeout(() => setSuccessMsg(null), 6000);
      } else {
        setError(brokerLoginResultText(r));
      }
    };
    if (loginResult) showLoginResult(loginResult);
    fetchUserAndBrokers();

    // A login tab opened from here (Upstox) reports back and closes itself.
    const handleLoginMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin) return;
      const r = brokerLoginFromMessage(e.data);
      if (!r) return;
      showLoginResult(r);
      window.dispatchEvent(new Event('broker-updated'));
    };
    window.addEventListener('message', handleLoginMessage);

    const handleBrokerUpdated = () => {
      console.log('[BrokersListView] Received broker-updated window event, refreshing list silently...');
      fetchUserAndBrokers(true);
    };

    window.addEventListener('broker-updated', handleBrokerUpdated);
    return () => {
      window.removeEventListener('broker-updated', handleBrokerUpdated);
      window.removeEventListener('message', handleLoginMessage);
    };
  }, []);

  const handleSelectBroker = (broker: Broker) => {
    setSelectedBroker(broker);
    setIsCreating(false);
    setBrokerName(broker.name);
    setSelectedPlatform(broker.external_broker_id || 'upstox');
    
    setTestResult(null);
    setCredentialRows(credentialRowsOf(broker));
  };

  const handleStartCreate = () => {
    setSelectedBroker(null);
    setIsCreating(true);
    setBrokerName('');
    const firstPlatform = externalBrokerIds[0]?.external_broker_id || 'upstox';
    setSelectedPlatform(firstPlatform);
    
    setCredentialRows(getDefaultCredentialRows(firstPlatform));
  };

  const handlePlatformChange = (platform: string) => {
    setSelectedPlatform(platform);
    setCredentialRows(getDefaultCredentialRows(platform));
  };

  const handleAddCredentialRow = () => {
    setCredentialRows([...credentialRows, { key: '', value: '', isSecret: false }]);
  };

  const handleRemoveCredentialRow = (index: number) => {
    const updated = [...credentialRows];
    updated.splice(index, 1);
    setCredentialRows(updated);
  };

  const handleCredentialRowChange = (index: number, field: 'key' | 'value' | 'isSecret', value: any) => {
    const updated = [...credentialRows];
    if (field === 'key') {
      updated[index].key = value;
      // Auto-detect secret fields for clean masking
      const lowKey = value.toLowerCase();
      if (lowKey.includes('secret') || lowKey.includes('token') || lowKey.includes('password') || lowKey.includes('key')) {
        updated[index].isSecret = true;
      }
    } else if (field === 'value') {
      updated[index].value = value;
    } else if (field === 'isSecret') {
      updated[index].isSecret = value;
    }
    setCredentialRows(updated);
  };

  const handleFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!brokerName.trim()) return;

    try {
      setSubmitting(true);
      setError(null);
      setSuccessMsg(null);

      // Convert rows back to object
      // A blank saved secret is left out, so the stored value is kept.
      const credentialsObj: Record<string, string> = {};
      credentialRows.forEach(row => {
        if (row.key.trim() && !(row.saved && !row.value.trim())) {
          credentialsObj[row.key.trim()] = row.value.trim();
        }
      });

      const payload = {
        name: brokerName.trim(),
        external_broker_id: selectedPlatform,
        credentials: credentialsObj
      };

      if (isCreating) {
        const createRes = await api.brokers.create(payload);
        setSuccessMsg('Broker registered successfully!');
        setIsCreating(false);
        if (createRes?.data) {
          handleSelectBroker(createRes.data);
        }
      } else if (selectedBroker) {
        const updateRes = await api.brokers.update(selectedBroker._id, payload);
        setSuccessMsg('Broker credentials updated successfully!');
        if (updateRes?.data) {
          handleSelectBroker(updateRes.data);
        }
      }

      await fetchUserAndBrokers();
      setTimeout(() => setSuccessMsg(null), 3000);
    } catch (err: any) {
      setError(err.message || 'Failed to save broker credentials');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteBroker = async (brokerId: string) => {
    if (!window.confirm('Are you sure you want to delete this broker integration? All associated configurations will be removed.')) {
      return;
    }

    try {
      setDeletingId(brokerId);
      setError(null);
      setSuccessMsg(null);

      await api.brokers.delete(brokerId);
      setSuccessMsg('Broker configuration deleted.');
      setSelectedBroker(null);
      setIsCreating(false);

      await fetchUserAndBrokers();
      setTimeout(() => setSuccessMsg(null), 3000);
    } catch (err: any) {
      setError(err.message || 'Failed to delete broker');
    } finally {
      setDeletingId(null);
    }
  };

  // Admin Section logic
  const handleAddExternalBroker = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newExtBrokerId.trim()) return;

    try {
      setSubmittingExt(true);
      setError(null);
      setSuccessMsg(null);
      await api.externalBrokers.create({ external_broker_id: newExtBrokerId.trim().toLowerCase() });
      setNewExtBrokerId('');
      setSuccessMsg('System API gateway registered successfully!');
      
      // Refresh list
      const extRes = await api.externalBrokers.list();
      setExternalBrokerIds(extRes.items);
      setTimeout(() => setSuccessMsg(null), 3000);
    } catch (err: any) {
      setError(err.message || 'Failed to add external broker platform');
    } finally {
      setSubmittingExt(false);
    }
  };

  const handleDeleteExternalBroker = async (id: string) => {
    if (!window.confirm('Are you sure you want to delete this system API gateway? Normal users will no longer be able to select it when creating brokers.')) {
      return;
    }

    try {
      setError(null);
      setSuccessMsg(null);
      await api.externalBrokers.delete(id);
      setSuccessMsg('System API gateway removed.');
      
      // Refresh list
      const extRes = await api.externalBrokers.list();
      setExternalBrokerIds(extRes.items);
      setTimeout(() => setSuccessMsg(null), 3000);
    } catch (err: any) {
      setError(err.message || 'Failed to delete system API gateway');
    }
  };

  const [connecting, setConnecting] = useState(false);
  const [growwTotp, setGrowwTotp] = useState('');

  const handleKiteLogin = async () => {
    if (!selectedBroker) return;
    setConnecting(true);
    setError(null);
    try {
      const { url } = await api.brokers.kiteLoginUrl(selectedBroker._id);
      window.location.href = url;
    } catch (err: any) {
      setError(err.message || 'Could not start the Kite login');
      setConnecting(false);
    }
  };

  const handleGrowwConnect = async () => {
    if (!selectedBroker) return;
    setConnecting(true);
    setError(null);
    try {
      await api.brokers.growwConnect(selectedBroker._id, growwTotp.trim() || undefined);
      setGrowwTotp('');
      setSuccessMsg('Groww connected for today. Sessions end at 6 AM IST.');
      setTimeout(() => setSuccessMsg(null), 4000);
      await fetchUserAndBrokers(true);
    } catch (err: any) {
      setError(err.message || 'Could not connect Groww');
    } finally {
      setConnecting(false);
    }
  };

  const getOAuthUrl = () => {
    const targetUserId = selectedBroker?.user_id || currentUserId;
    return getUpstoxOAuthStartUrl(targetUserId, selectedBroker?._id);
  };

  const getBrokerAuthStatus = (broker: Broker): 'authorized' | 'expired' | 'disconnected' => authStatusOf(broker);

  const handleTestConnection = async () => {
    if (!selectedBroker) return;
    setTesting(true);
    setTestResult(null);
    setError(null);
    try {
      const res = await api.brokers.test(selectedBroker._id);
      setTestResult(res.data);
    } catch (err: any) {
      setError(err.message || 'Connection test failed');
    } finally {
      setTesting(false);
    }
  };

  const getAuthStatusLabel = (status: 'authorized' | 'expired' | 'disconnected') => {
    switch (status) {
      case 'authorized':
        return 'AUTHORIZED';
      case 'expired':
        return 'EXPIRED';
      default:
        return 'DISCONNECTED';
    }
  };

  const getAuthStatusClasses = (status: 'authorized' | 'expired' | 'disconnected') => {
    switch (status) {
      case 'authorized':
        return 'bg-emerald-950/60 border border-emerald-900/30 text-emerald-400';
      case 'expired':
        return 'bg-rose-950/60 border border-rose-900/30 text-rose-400';
      default:
        return 'bg-amber-950/60 border border-amber-900/30 text-amber-400';
    }
  };

  const getAuthStatusDotClass = (status: 'authorized' | 'expired' | 'disconnected') => {
    switch (status) {
      case 'authorized':
        return 'bg-emerald-400';
      case 'expired':
        return 'bg-rose-400';
      default:
        return 'bg-amber-400';
    }
  };

  return (
    <div className="p-4 sm:p-8 space-y-8 text-slate-100 min-h-screen bg-slate-950 font-sans">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between border-b border-slate-800 pb-5 gap-4">
        <div>
          <h1 className="text-2xl font-black tracking-tight text-white flex items-center gap-2.5">
            <Globe className="w-7 h-7 text-indigo-400" />
            Brokers Directory
          </h1>
          <p className="text-xs text-slate-400 mt-1.5 leading-relaxed">
            Manage external broker API configurations. Live and real-time paper trades leverage user-defined broker integrations.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button 
            onClick={fetchUserAndBrokers}
            className="p-2 bg-slate-900 hover:bg-slate-800 text-slate-400 hover:text-white rounded-xl border border-slate-800 transition-colors cursor-pointer"
            title="Refresh Directory"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
          <button
            onClick={handleStartCreate}
            className="bg-slate-900 hover:bg-slate-800 text-slate-300 hover:text-white font-bold py-2 px-3 rounded-xl text-xs flex items-center gap-1.5 border border-slate-800 transition-colors cursor-pointer"
            title="Enter key-value settings by hand (custom or advanced setups)"
          >
            <Plus className="w-4 h-4" />
            Custom setup
          </button>
          <button
            onClick={() => setShowWizard(true)}
            className="bg-indigo-600 hover:bg-indigo-500 text-white font-bold py-2 px-4 rounded-xl text-xs flex items-center gap-1.5 transition-all shadow-lg hover:shadow-indigo-500/10 cursor-pointer"
          >
            <Plug className="w-4 h-4" />
            Connect a broker
          </button>
        </div>
      </div>

      {/* Notifications */}
      {error && (
        <div className="p-4 bg-rose-950/30 border border-rose-900/30 text-rose-300 rounded-xl text-xs flex items-center gap-3 animate-fade-in">
          <ShieldAlert className="w-5 h-5 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {successMsg && (
        <div className="p-4 bg-emerald-950/30 border border-emerald-900/30 text-emerald-300 rounded-xl text-xs flex items-center gap-3 animate-fade-in">
          <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Main Workspace Layout */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
        
        {/* Left Column: Brokers Grid List */}
        <div className="lg:col-span-1 space-y-6">
          <div className="space-y-4">
            <h2 className="text-xs font-bold uppercase font-mono tracking-wider text-slate-400 flex items-center justify-between">
              <span>Registered Platforms</span>
              <span className="bg-slate-900 text-slate-500 text-[10px] px-2 py-0.5 rounded-full font-sans font-normal">
                {brokers.length} integrations
              </span>
            </h2>
            
            {loading ? (
              <div className="flex items-center justify-center p-16 bg-slate-900/20 border border-slate-900 rounded-2xl">
                <Loader2 className="w-6 h-6 animate-spin text-indigo-400" />
              </div>
            ) : brokers.length === 0 ? (
              <div className="text-center p-16 bg-slate-900/20 border border-slate-900 rounded-2xl text-slate-500 text-xs">
                No integrated brokers found. Setup your first integration to get started.
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3">
                {brokers.map((broker) => {
                  const isSelected = selectedBroker?._id === broker._id;
                  const authStatus = getBrokerAuthStatus(broker);
                  
                  return (
                    <div 
                      key={broker._id} 
                      onClick={() => handleSelectBroker(broker)}
                      className={`p-4 bg-slate-900/40 backdrop-blur-xs border rounded-xl flex items-center justify-between hover:border-slate-700 transition-all shadow-md cursor-pointer ${
                        isSelected ? 'border-indigo-500 bg-indigo-950/10 shadow-indigo-950/5' : 'border-slate-800/80'
                      }`}
                    >
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-2">
                          <Landmark className={`w-4 h-4 ${broker.is_internal ? 'text-indigo-400' : 'text-slate-400'}`} />
                          <h3 className="font-bold text-sm text-slate-200">{broker.name}</h3>
                        </div>
                        
                        <div className="flex items-center gap-2">
                          <span className={`text-[9px] font-mono font-bold px-1.5 py-0.5 rounded ${
                            broker.is_internal 
                              ? 'bg-indigo-950/80 border border-indigo-900/50 text-indigo-400' 
                              : 'bg-slate-850 border border-slate-800 text-slate-400'
                          }`}>
                            {broker.is_internal ? 'INTERNAL' : (broker.external_broker_id?.toUpperCase() || 'CUSTOM')}
                          </span>
                          
                          {!broker.is_internal && (
                            <span className={`text-[9px] font-mono font-bold px-1.5 py-0.5 rounded flex items-center gap-1 ${getAuthStatusClasses(authStatus)}`}>
                              <span className={`w-1 h-1 rounded-full ${getAuthStatusDotClass(authStatus)}`} />
                              {getAuthStatusLabel(authStatus)}
                            </span>
                          )}
                        </div>
                      </div>
                      
                      {!broker.is_internal && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteBroker(broker._id);
                          }}
                          disabled={deletingId === broker._id}
                          className="p-2 hover:bg-rose-950/40 text-slate-500 hover:text-rose-400 rounded-lg transition-colors cursor-pointer"
                          title="Delete Configuration"
                        >
                          {deletingId === broker._id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Trash2 className="w-3.5 h-3.5" />
                          )}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Admin Management Panel */}
          {isAdmin && (
            <div className="bg-slate-900/50 border border-indigo-950 p-5 rounded-2xl shadow-xl space-y-4">
              <h3 className="text-xs font-bold uppercase font-mono tracking-wider text-indigo-400 flex items-center gap-2">
                <Settings className="w-4 h-4" />
                API Gateways (Admin Panel)
              </h3>
              <p className="text-[10px] text-slate-400 leading-normal">
                Define the available broker connection adapters at the system level.
              </p>

              <div className="space-y-3">
                {/* Add new */}
                <form onSubmit={handleAddExternalBroker} className="flex gap-2">
                  <input
                    type="text"
                    required
                    placeholder="e.g. zerodha, fyers"
                    value={newExtBrokerId}
                    onChange={(e) => setNewExtBrokerId(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''))}
                    className="flex-1 bg-slate-950 border border-slate-800 rounded-xl px-3 py-2 text-xs text-slate-100 placeholder-slate-750 focus:outline-hidden focus:border-indigo-500 transition-colors"
                  />
                  <button
                    type="submit"
                    disabled={submittingExt || !newExtBrokerId.trim()}
                    className="bg-indigo-650 hover:bg-indigo-600 text-white font-bold px-3 rounded-xl text-xs flex items-center justify-center transition-colors disabled:opacity-50 cursor-pointer"
                  >
                    {submittingExt ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Plus className="w-3.5 h-3.5" />}
                  </button>
                </form>

                {/* List of registered external broker keys */}
                <div className="space-y-1.5 max-h-48 overflow-y-auto border border-slate-850 rounded-xl p-2 bg-slate-950/30">
                  {externalBrokerIds.length === 0 ? (
                    <p className="text-[10px] text-slate-600 p-2 italic text-center">No systems registered.</p>
                  ) : (
                    externalBrokerIds.map((ext) => (
                      <div key={ext._id} className="flex items-center justify-between p-2 bg-slate-900/80 border border-slate-800/80 rounded-lg">
                        <span className="text-[11px] font-mono font-bold text-slate-300">{ext.external_broker_id}</span>
                        <button
                          type="button"
                          onClick={() => handleDeleteExternalBroker(ext._id)}
                          className="p-1 hover:bg-rose-950/40 text-slate-500 hover:text-rose-400 rounded-md transition-colors cursor-pointer"
                          title="Remove Platform"
                        >
                          <Trash2 className="w-3 h-3" />
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Right Column: Broker Configuration Workspace */}
        <div className="lg:col-span-2 space-y-4">
          <h2 className="text-xs font-bold uppercase font-mono tracking-wider text-slate-400">
            {isCreating ? 'Configure New Integration' : 'Integration Dashboard'}
          </h2>

          {!isCreating && !selectedBroker ? (
            <div className="bg-slate-900/30 border border-slate-900 p-12 rounded-2xl text-center space-y-3">
              <Landmark className="w-12 h-12 text-slate-700 mx-auto stroke-1" />
              <div className="space-y-1">
                <p className="text-slate-400 text-xs font-bold">No Broker Selected</p>
                <p className="text-slate-500 text-[11px] max-w-xs mx-auto leading-normal">
                  Select a registered broker platform from the left panel to configure its access credentials, API secrets, and connection state.
                </p>
              </div>
            </div>
          ) : (
            <div className="bg-slate-900/40 backdrop-blur-md border border-slate-800/80 rounded-2xl shadow-xl p-6 space-y-6">
              
              {/* Detail Header */}
              <div className="flex items-center justify-between border-b border-slate-800 pb-4">
                <div className="flex items-center gap-3">
                  <Landmark className="w-6 h-6 text-indigo-400" />
                  <div>
                    <h3 className="font-extrabold text-base text-white">
                      {isCreating ? 'New Broker Configuration' : selectedBroker?.name}
                    </h3>
                    <p className="text-[10px] text-slate-500 font-mono mt-0.5">
                      {isCreating ? 'Registering a new API gateway' : `Platform ID: ${selectedBroker?._id}`}
                    </p>
                  </div>
                </div>

                {!isCreating && selectedBroker?.is_internal && (
                  <span className="text-[10px] font-mono font-bold px-2 py-0.5 rounded bg-indigo-950/80 border border-indigo-900 text-indigo-400">
                    Cobra Trades Sandbox Broker
                  </span>
                )}
              </div>

              {/* Read Only/Internal Warning */}
              {!isCreating && selectedBroker?.is_internal ? (
                <div className="space-y-4">
                  <div className="p-4 bg-indigo-950/20 border border-indigo-900/30 rounded-xl flex items-start gap-3">
                    <Info className="w-5 h-5 text-indigo-400 shrink-0 mt-0.5" />
                    <div className="space-y-1">
                      <h4 className="text-xs font-bold text-slate-200">Simulation Environment</h4>
                      <p className="text-[11px] text-slate-400 leading-relaxed">
                        The Cobra Trades broker is the system's built-in simulation engine. It requires zero configuration, does not execute real-world orders, and executes trades instantly against virtual balances.
                      </p>
                    </div>
                  </div>
                  
                  <div className="p-4 bg-slate-950 border border-slate-850 rounded-xl space-y-3">
                    <h4 className="text-xs font-bold text-slate-400 uppercase font-mono tracking-wider">Features Available</h4>
                    <ul className="text-[11px] text-slate-400 space-y-1.5 list-disc pl-4 leading-normal">
                      <li>Unlimited sandbox accounts & virtual cash deposits</li>
                      <li>High-frequency simulation backtest execution</li>
                      <li>Zero slippage, zero broker commission options</li>
                      <li>Simulated order books & ledger reports</li>
                    </ul>
                  </div>
                </div>
              ) : (
                /* Editable Form */
                <form onSubmit={handleFormSubmit} className="space-y-6">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    {/* Broker Display Name */}
                    <div className="space-y-1.5 col-span-2 sm:col-span-1">
                      <label className="text-[10px] uppercase font-mono tracking-wider font-bold text-slate-400">Broker Name</label>
                      <input
                        type="text"
                        required
                        placeholder="e.g., My Upstox Account"
                        value={brokerName}
                        onChange={(e) => setBrokerName(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-100 placeholder-slate-650 focus:outline-hidden focus:border-indigo-500 transition-colors"
                      />
                    </div>

                    {/* External Broker ID (Choice from db list) */}
                    <div className="space-y-1.5 col-span-2 sm:col-span-1">
                      <label className="text-[10px] uppercase font-mono tracking-wider font-bold text-slate-400">Broker Platform</label>
                      <select
                        value={selectedPlatform}
                        onChange={(e) => handlePlatformChange(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-800 rounded-xl px-4 py-2.5 text-xs text-slate-100 focus:outline-hidden focus:border-indigo-500 transition-colors"
                      >
                        {externalBrokerIds.map((ext) => (
                          <option key={ext._id} value={ext.external_broker_id}>
                            {ext.external_broker_id.toUpperCase()} API
                          </option>
                        ))}
                        {externalBrokerIds.length === 0 && (
                          <option value="upstox">UPSTOX API</option>
                        )}
                        <option value="custom">CUSTOM / GENERIC</option>
                      </select>
                    </div>

                    {/* Dynamic Credentials Section */}
                    <div className="col-span-2 border-t border-slate-800/80 my-2 pt-4 space-y-4">
                      <div className="flex items-center justify-between">
                        <div>
                          <h4 className="text-xs font-bold uppercase font-mono tracking-wider text-indigo-400 flex items-center gap-1.5">
                            <Key className="w-4 h-4" />
                            API Gateway Credentials
                          </h4>
                          <p className="text-[10px] text-slate-500 mt-1">
                            Configure key-value settings required by the broker gateway.
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={handleAddCredentialRow}
                          className="bg-slate-900 hover:bg-slate-800 text-[10px] font-bold font-mono px-2.5 py-1.5 rounded-lg border border-slate-800 transition-colors flex items-center gap-1 cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5 text-indigo-400" />
                          Add Setting
                        </button>
                      </div>

                      {/* Key-Value Fields list */}
                      <div className="space-y-3">
                        {credentialRows.length === 0 ? (
                          <div className="p-6 text-center border border-dashed border-slate-800 rounded-xl text-[11px] text-slate-555">
                            No credentials parameters configured. Add parameters above.
                          </div>
                        ) : (
                          credentialRows.map((row, index) => (
                            <CredentialRow
                              key={index}
                              index={index}
                              row={row}
                              onChange={handleCredentialRowChange}
                              onRemove={handleRemoveCredentialRow}
                            />
                          ))
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Connection and Authentication flow */}
                  {!isCreating && selectedBroker && selectedPlatform === 'upstox' && (() => {
                    const authStatus = getBrokerAuthStatus(selectedBroker);
                    const isAuthorized = authStatus === 'authorized';

                    const currentClientId = credentialRows.find(r => r.key === 'client_id')?.value?.trim() || '';
                    const currentClientSecret = credentialRows.find(r => r.key === 'client_secret')?.value?.trim() || '';
                    const secretSaved = (selectedBroker.secrets_set || []).includes('client_secret');
                    const isDummyOrMissing = !currentClientId ||
                      currentClientId.toLowerCase().startsWith('dummy') ||
                      (!currentClientSecret && !secretSaved) ||
                      currentClientSecret.toLowerCase().startsWith('dummy');

                    const savedClientId = selectedBroker.credentials?.client_id || '';
                    // Secrets are never sent to the browser: anything typed is an unsaved change.
                    const hasUnsavedChanges = currentClientId !== savedClientId || Boolean(currentClientSecret);

                    return (
                    <div className="p-4 bg-slate-950 border border-slate-850 rounded-xl space-y-4">
                      <div className="flex items-center justify-between">
                        <div>
                          <h4 className="text-xs font-bold text-slate-200">OAuth Access Authorization</h4>
                          <p className="text-[10px] text-slate-500 mt-0.5 leading-normal">
                            Connect your Upstox trading account by completing the secure broker login dialog.
                          </p>
                        </div>
                        
                        <span className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded flex items-center gap-1 ${getAuthStatusClasses(authStatus)}`}>
                          {getAuthStatusLabel(authStatus)}
                        </span>
                      </div>

                      {authStatus === 'expired' && (
                        <div className="p-3 bg-rose-950/20 border border-rose-900/30 rounded-lg">
                          <p className="text-[10px] text-rose-300 leading-normal">
                            Your Upstox session expired. Please re-authenticate to resume live market data and order placement.
                          </p>
                        </div>
                      )}

                      {isDummyOrMissing && (
                        <div className="p-3 bg-amber-950/30 border border-amber-900/40 rounded-lg flex items-start gap-2.5">
                          <ShieldAlert className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                          <div className="text-[10px] text-amber-300 leading-normal space-y-1">
                            <p className="font-bold">Upstox API Credentials Required</p>
                            <p className="text-amber-300/80">
                              Please enter and save your valid Upstox API credentials (<span className="font-mono text-amber-200">client_id</span> and <span className="font-mono text-amber-200">client_secret</span>) above. Dummy placeholders cannot be used to connect to Upstox.
                            </p>
                          </div>
                        </div>
                      )}

                      {!isDummyOrMissing && hasUnsavedChanges && (
                        <div className="p-3 bg-indigo-950/30 border border-indigo-900/40 rounded-lg flex items-center gap-2">
                          <Info className="w-4 h-4 text-indigo-400 shrink-0" />
                          <p className="text-[10px] text-indigo-300 leading-normal">
                            You have unsaved changes in credentials. Please click <strong>Save Credentials</strong> before logging in.
                          </p>
                        </div>
                      )}


                      {isDummyOrMissing || hasUnsavedChanges ? (
                        <button
                          type="button"
                          disabled
                          className="inline-flex items-center gap-1.5 px-4 py-2 bg-slate-900 text-slate-500 font-bold font-mono tracking-wide rounded-lg text-[10px] border border-slate-800 cursor-not-allowed opacity-60"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          {isDummyOrMissing
                            ? 'Authenticate with Upstox (Credentials Required)'
                            : 'Save Credentials First to Authenticate'}
                        </button>
                      ) : (
                        <a
                          href={getOAuthUrl()}
                          target="_blank"
                          rel="opener"
                          className="inline-flex items-center gap-1.5 px-4 py-2 bg-slate-850 hover:bg-slate-800 text-indigo-400 hover:text-indigo-300 font-bold font-mono tracking-wide rounded-lg text-[10px] border border-indigo-900/65 transition-colors cursor-pointer shadow-md"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                          {isAuthorized ? 'Re-authenticate Account' : 'Authenticate / Login with Upstox'}
                        </a>
                      )}
                    </div>
                    );
                  })()}

                  {/* Daily session for Zerodha and Groww */}
                  {!isCreating && selectedBroker && (selectedPlatform === 'zerodha' || selectedPlatform === 'groww') && (() => {
                    const isZerodha = selectedPlatform === 'zerodha';
                    const creds = selectedBroker.credentials || {};
                    const secretsSet = selectedBroker.secrets_set || [];
                    const has = (k: 'api_key' | 'api_secret' | 'totp_secret') => secretsSet.includes(k) || Boolean(creds[k]);
                    const saved = { totp_secret: has('totp_secret') };
                    const missing = isZerodha
                      ? !has('api_key') || !has('api_secret')
                      : !has('api_key') || (!has('totp_secret') && !has('api_secret') && !growwTotp.trim());
                    const brokerLabel = isZerodha ? 'Zerodha' : 'Groww';
                    return (
                      <div className="p-4 bg-slate-950 border border-slate-850 rounded-xl space-y-3">
                        <div className="flex items-center justify-between gap-3">
                          <div>
                            <h4 className="text-xs font-bold text-slate-200">Daily {brokerLabel} session</h4>
                            <p className="text-[10px] text-slate-500 mt-0.5 leading-normal">
                              {isZerodha
                                ? 'Sign in on Kite once each trading day. The session ends at 6 AM IST.'
                                : 'With a saved totp_secret the session renews itself every morning; otherwise connect once each trading day.'}
                            </p>
                          </div>
                          <span className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded flex items-center gap-1 ${getAuthStatusClasses(getBrokerAuthStatus(selectedBroker))}`}>
                            {getAuthStatusLabel(getBrokerAuthStatus(selectedBroker))}
                          </span>
                        </div>

                        {isZerodha && (
                          <div className="p-3 bg-slate-900 border border-slate-800 rounded-lg text-[10px] text-slate-400 leading-normal space-y-1">
                            <p>Set this redirect URL on your Kite Connect app:</p>
                            <p className="font-mono text-slate-300 break-all">{getKiteRedirectUrl()}</p>
                            <p>Kite only accepts API orders from a registered static IP; register the platform's outbound IP on the app too.</p>
                          </div>
                        )}

                        {!isZerodha && !saved.totp_secret && (
                          <label className="block text-[10px] text-slate-400 space-y-1">
                            <span>6-digit TOTP code from your authenticator (optional if api_secret is saved)</span>
                            <input
                              type="text"
                              inputMode="numeric"
                              autoComplete="one-time-code"
                              maxLength={6}
                              value={growwTotp}
                              onChange={(e) => setGrowwTotp(e.target.value.replace(/\D/g, ''))}
                              className="w-32 bg-slate-900 border border-slate-800 rounded-lg px-3 py-1.5 text-xs font-mono text-slate-200 focus:outline-none focus:border-indigo-700"
                            />
                          </label>
                        )}

                        {missing && (
                          <p className="text-[10px] text-amber-300 leading-normal">
                            Save {isZerodha ? 'api_key and api_secret' : 'api_key and totp_secret (or api_secret)'} above first.
                          </p>
                        )}

                        <button
                          type="button"
                          disabled={missing || connecting}
                          onClick={isZerodha ? handleKiteLogin : handleGrowwConnect}
                          className="inline-flex items-center gap-1.5 px-4 py-2 bg-slate-850 hover:bg-slate-800 text-indigo-400 hover:text-indigo-300 font-bold font-mono tracking-wide rounded-lg text-[10px] border border-indigo-900/65 transition-colors cursor-pointer shadow-md disabled:opacity-60 disabled:cursor-not-allowed"
                        >
                          {connecting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ExternalLink className="w-3.5 h-3.5" />}
                          {isZerodha ? 'Log in with Kite' : 'Connect Groww'}
                        </button>
                      </div>
                    );
                  })()}

                  {/* Live connection test (funds call with today's session) */}
                  {!isCreating && selectedBroker && ['upstox', 'zerodha', 'groww'].includes(selectedPlatform) && (
                    <div className="p-4 bg-slate-950 border border-slate-850 rounded-xl space-y-2">
                      <div className="flex items-center justify-between gap-3">
                        <div>
                          <h4 className="text-xs font-bold text-slate-200">Connection test</h4>
                          <p className="text-[10px] text-slate-500 mt-0.5">Reads your available cash from the broker with today's session. No order is placed.</p>
                        </div>
                        <button
                          type="button"
                          onClick={handleTestConnection}
                          disabled={testing}
                          className="inline-flex items-center gap-1.5 px-3 py-2 bg-slate-900 hover:bg-slate-800 text-slate-200 font-bold rounded-lg text-[10px] border border-slate-700 transition-colors cursor-pointer disabled:opacity-60"
                        >
                          {testing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <CheckCircle2 className="w-3.5 h-3.5" />}
                          Test connection
                        </button>
                      </div>
                      {testResult && (
                        <p className={`text-[11px] ${testResult.ok ? 'text-emerald-300' : 'text-amber-300'}`} role="status">
                          {testResult.ok ? `${testResult.message}. Available cash: ${formatCash(testResult.available_cash)}.` : testResult.message}
                        </p>
                      )}
                    </div>
                  )}

                  {/* Actions Footer */}
                  <div className="flex items-center justify-between border-t border-slate-800 pt-4 mt-2">
                    {isCreating ? (
                      <button
                        type="button"
                        onClick={() => setIsCreating(false)}
                        className="text-xs text-slate-400 hover:text-white transition-colors cursor-pointer"
                      >
                        Cancel
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => handleDeleteBroker(selectedBroker!._id)}
                        className="text-xs text-rose-400 hover:text-rose-300 hover:underline flex items-center gap-1 transition-colors cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Delete Integration
                      </button>
                    )}

                    <button
                      type="submit"
                      disabled={submitting}
                      className="bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-bold py-2 px-4 rounded-xl text-xs flex items-center gap-1.5 transition-all shadow-md cursor-pointer"
                    >
                      {submitting ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <>
                          <Save className="w-4 h-4" />
                          {isCreating ? 'Register Connection' : 'Save Credentials'}
                        </>
                      )}
                    </button>
                  </div>
                </form>
              )}

            </div>
          )}

        </div>

      </div>

      {showWizard && (
        <ConnectBrokerWizard
          enabledPlatforms={externalBrokerIds.map((e) => e.external_broker_id)}
          currentUserId={currentUserId}
          onClose={() => {
            setShowWizard(false);
            fetchUserAndBrokers(true);
          }}
          onSaved={(b) => {
            handleSelectBroker(b);
            fetchUserAndBrokers(true);
          }}
        />
      )}
    </div>
  );
}

// Sub-component for clean Credential Row management
interface CredentialRowProps {
  key?: any;
  index: number;
  row: CredentialRowValue;
  onChange: (index: number, field: 'key' | 'value' | 'isSecret', value: any) => void;
  onRemove: (index: number) => void;
}

function CredentialRow({ index, row, onChange, onRemove }: CredentialRowProps) {
  const [showVal, setShowVal] = useState(false);

  return (
    <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 bg-slate-950/60 p-3 border border-slate-850 rounded-xl animate-fade-in">
      {/* Parameter Key */}
      <div className="flex-1">
        <input
          type="text"
          required
          placeholder="Setting Key (e.g. client_id)"
          value={row.key}
          onChange={(e) => onChange(index, 'key', e.target.value)}
          className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 placeholder-slate-700 focus:outline-hidden focus:border-indigo-500 transition-colors font-mono"
        />
      </div>

      {/* Parameter Value */}
      <div className="flex-1.5 flex items-center gap-1.5 relative">
        <input
          type={row.isSecret && !showVal ? "password" : "text"}
          required={!row.saved}
          placeholder={row.saved ? 'Saved (leave blank to keep)' : 'Value'}
          value={row.value}
          onChange={(e) => onChange(index, 'value', e.target.value)}
          className="w-full bg-slate-900 border border-slate-800 rounded-lg pl-3 pr-8 py-2 text-xs text-slate-200 placeholder-slate-700 focus:outline-hidden focus:border-indigo-500 transition-colors font-mono"
        />
        {row.isSecret && (
          <button
            type="button"
            onClick={() => setShowVal(!showVal)}
            className="absolute right-2 text-slate-500 hover:text-slate-300"
          >
            {showVal ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
          </button>
        )}
      </div>

      {/* Mode/Delete actions */}
      <div className="flex items-center gap-1 justify-end mt-2 sm:mt-0">
        <button
          type="button"
          onClick={() => onChange(index, 'isSecret', !row.isSecret)}
          className={`p-1.5 rounded-lg border text-[10px] font-mono transition-all cursor-pointer ${
            row.isSecret
              ? 'bg-indigo-950/60 border-indigo-900 text-indigo-400'
              : 'bg-slate-900 border-slate-800 text-slate-500 hover:text-slate-350'
          }`}
          title="Toggle Password Masking"
        >
          {row.isSecret ? 'MASKED' : 'PLAIN'}
        </button>
        <button
          type="button"
          onClick={() => onRemove(index)}
          className="p-2 hover:bg-rose-950/40 text-slate-500 hover:text-rose-450 rounded-lg transition-colors cursor-pointer"
          title="Remove Row"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>
  );
}
