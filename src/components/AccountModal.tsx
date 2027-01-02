import React, { useEffect, useState } from 'react';
import { Info, KeyRound, ShieldAlert, X } from 'lucide-react';
import type {
  AccountSummary,
  CreateBybitAccountInput,
  CredentialSource,
  OrderMode,
  PresetName,
  TradingMode,
  UpdateBybitAccountInput,
} from '../../shared/schemas/trading';
import type { MutationResult } from '../hooks/useTradingSocket';

interface AccountModalProps {
  open: boolean;
  editingAccount: AccountSummary | null;
  onClose: () => void;
  onCreate: (input: CreateBybitAccountInput) => Promise<MutationResult>;
  onUpdate: (accountId: string, input: UpdateBybitAccountInput) => Promise<MutationResult>;
}

export const AccountModal: React.FC<AccountModalProps> = ({
  open,
  editingAccount,
  onClose,
  onCreate,
  onUpdate,
}) => {
  const isEdit = Boolean(editingAccount);

  const [name, setName] = useState('');
  const [label, setLabel] = useState('');
  const [bybitUid, setBybitUid] = useState('');
  const [mode, setMode] = useState<TradingMode>('PAPER');
  const [credentialSource, setCredentialSource] = useState<CredentialSource>('NONE');
  const [envPrefix, setEnvPrefix] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [recvWindow, setRecvWindow] = useState(5000);
  const [initialPaperEquity, setInitialPaperEquity] = useState(25000);
  const [preset, setPreset] = useState<PresetName>('8Sleeve_Dual');
  const [riskProfile, setRiskProfile] = useState<'BALANCED' | 'AGGRESSIVE' | 'CUSTOM'>('BALANCED');
  const [orderMode, setOrderMode] = useState<OrderMode>('POST_ONLY_LIMIT');
  const [confirmationText, setConfirmationText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setConfirmationText('');
    setApiKey('');
    setApiSecret('');

    if (editingAccount) {
      setName(editingAccount.name);
      setLabel(editingAccount.label);
      setBybitUid(editingAccount.bybitUid);
      setMode(editingAccount.mode);
      setCredentialSource(editingAccount.credentialSource);
      setEnvPrefix(editingAccount.envPrefix);
      setRecvWindow(editingAccount.recvWindow);
      setInitialPaperEquity(editingAccount.initialPaperEquity);
      setPreset(editingAccount.preset);
      setRiskProfile(editingAccount.riskProfile);
      setOrderMode(editingAccount.orderMode);
    } else {
      setName('');
      setLabel('');
      setBybitUid('');
      setMode('PAPER');
      setCredentialSource('NONE');
      setEnvPrefix('BYBIT_SUB1');
      setRecvWindow(5000);
      setInitialPaperEquity(25000);
      setPreset('8Sleeve_Dual');
      setRiskProfile('BALANCED');
      setOrderMode('POST_ONLY_LIMIT');
    }
  }, [open, editingAccount]);

  if (!open) return null;

  const handleModeChange = (nextMode: TradingMode) => {
    setMode(nextMode);
    if (nextMode !== 'PAPER' && credentialSource === 'NONE') {
      setCredentialSource('STORED');
    }
    if (nextMode === 'PAPER' && !isEdit) {
      setCredentialSource('NONE');
    }
  };

  const needsMainnetConfirm =
    mode === 'MAINNET' && (!isEdit || editingAccount?.mode !== 'MAINNET');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmedName = name.trim();
    if (trimmedName.length < 2) {
      setError('Account name must be at least 2 characters.');
      return;
    }

    if (needsMainnetConfirm && confirmationText.trim() !== 'ENABLE MAINNET') {
      setError('Type ENABLE MAINNET exactly to authorize a live mainnet Bybit account.');
      return;
    }

    if (credentialSource === 'ENV' && !/^[A-Z][A-Z0-9_]{0,31}$/.test(envPrefix.trim())) {
      setError('Env prefix must be uppercase letters, numbers, or underscores (e.g. BYBIT_SUB1).');
      return;
    }

    if (credentialSource === 'STORED') {
      const hasKey = apiKey.trim().length > 0;
      const hasSecret = apiSecret.trim().length > 0;
      if (!isEdit && (!hasKey || !hasSecret)) {
        setError('Enter both Bybit API Key and API Secret for stored encrypted credentials.');
        return;
      }
      if (isEdit && hasKey !== hasSecret) {
        setError('Enter both API Key and API Secret together when rotating credentials.');
        return;
      }
      if (
        isEdit &&
        !hasKey &&
        !(editingAccount?.credentialSource === 'STORED' && editingAccount.hasCredentials)
      ) {
        setError('Enter both Bybit API Key and API Secret to store encrypted credentials.');
        return;
      }
    }

    if (mode !== 'PAPER' && credentialSource === 'NONE') {
      setError(`${mode} accounts require either Stored Credentials or an Env Variable prefix.`);
      return;
    }

    setSubmitting(true);
    try {
      let res: MutationResult;
      if (isEdit && editingAccount) {
        const patch: UpdateBybitAccountInput = {
          name: trimmedName,
          label: label.trim(),
          bybitUid: bybitUid.trim(),
          mode,
          credentialSource,
          envPrefix: credentialSource === 'ENV' ? envPrefix.trim() : '',
          recvWindow,
          initialPaperEquity,
          ...(apiKey.trim() && apiSecret.trim()
            ? { apiKey: apiKey.trim(), apiSecret: apiSecret.trim() }
            : {}),
          ...(needsMainnetConfirm ? { confirmationText: confirmationText.trim() } : {}),
        };
        res = await onUpdate(editingAccount.id, patch);
      } else {
        const payload: CreateBybitAccountInput = {
          name: trimmedName,
          label: label.trim(),
          bybitUid: bybitUid.trim(),
          mode,
          credentialSource,
          envPrefix: credentialSource === 'ENV' ? envPrefix.trim() : '',
          ...(credentialSource === 'STORED'
            ? { apiKey: apiKey.trim(), apiSecret: apiSecret.trim() }
            : {}),
          recvWindow,
          initialPaperEquity,
          preset,
          riskProfile,
          orderMode,
          ...(needsMainnetConfirm ? { confirmationText: confirmationText.trim() } : {}),
        };
        res = await onCreate(payload);
      }

      if (!res.ok) {
        setError(res.error ?? 'Failed to save Bybit account.');
        return;
      }
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface/80 backdrop-blur-sm p-4 overflow-y-auto"
      role="dialog"
      aria-modal="true"
      aria-labelledby="account-modal-title"
    >
      <div className="w-full max-w-xl rounded-xl border border-border-strong bg-surface-elevated p-5 shadow-2xl my-auto max-h-[92dvh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-accent-primary/15 text-accent-primary shrink-0">
              <KeyRound className="h-5 w-5" />
            </div>
            <div>
              <h2 id="account-modal-title" className="text-base font-semibold text-text-primary">
                {isEdit ? `Edit Account: ${editingAccount?.name}` : 'Add Bybit Trading Account'}
              </h2>
              <p className="text-xs text-text-muted mt-0.5">
                Each account runs an isolated strategy ledger, risk profile, and Bybit V5 session.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close account modal"
            className="rounded-md p-1.5 text-text-muted hover:bg-surface-hover hover:text-text-primary min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] flex items-center justify-center shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-4">
          {/* Account Identity */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="acct-name" className="block text-xs font-medium text-text-secondary mb-1">
                Account Name
              </label>
              <input
                id="acct-name"
                type="text"
                required
                minLength={2}
                maxLength={64}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Bybit Main UTA or Momentum Sub"
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[40px]"
              />
            </div>

            <div>
              <label htmlFor="acct-label" className="block text-xs font-medium text-text-secondary mb-1">
                Subaccount Tag (Optional)
              </label>
              <input
                id="acct-label"
                type="text"
                maxLength={48}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. Sub #3, Prop Desk"
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[40px]"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label htmlFor="acct-mode" className="block text-xs font-medium text-text-secondary mb-1">
                Bybit Environment
              </label>
              <select
                id="acct-mode"
                value={mode}
                onChange={(e) => handleModeChange(e.target.value as TradingMode)}
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
              >
                <option value="PAPER">PAPER (Simulated Ledger)</option>
                <option value="TESTNET">TESTNET (Bybit V5 Testnet)</option>
                <option value="DEMO">DEMO (Bybit V5 Demo Trading)</option>
                <option value="MAINNET">MAINNET (Live Bybit V5)</option>
              </select>
            </div>

            <div>
              <label htmlFor="acct-uid" className="block text-xs font-medium text-text-secondary mb-1">
                Bybit UID (Optional)
              </label>
              <input
                id="acct-uid"
                type="text"
                maxLength={32}
                value={bybitUid}
                onChange={(e) => setBybitUid(e.target.value)}
                placeholder="e.g. 10482910"
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[40px]"
              />
            </div>
          </div>

          {mode === 'DEMO' && (
            <div
              data-testid="demo-mode-helper-note"
              className="rounded-lg border border-cyan-400/40 bg-cyan-500/10 p-3 flex items-start gap-2.5 text-xs text-cyan-300"
            >
              <Info className="h-4 w-4 text-cyan-400 shrink-0 mt-0.5" aria-hidden="true" />
              <p className="leading-relaxed">
                Use a System-generated API key created inside bybit.com → Demo Trading (not
                testnet.bybit.com). Demo uses live mainnet prices; order history is kept ~7 days.
              </p>
            </div>
          )}

          {/* Credentials Section */}
          <div className="rounded-lg border border-border-subtle bg-surface p-3.5 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-text-primary">
                Bybit API Credentials
              </span>
              <span className="text-[11px] text-text-muted">
                Encrypted server-side (AES-256-GCM) · Never sent back to browser
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="acct-cred-source"
                  className="block text-xs font-medium text-text-secondary mb-1"
                >
                  Credential Source
                </label>
                <select
                  id="acct-cred-source"
                  value={credentialSource}
                  onChange={(e) => setCredentialSource(e.target.value as CredentialSource)}
                  className="w-full rounded-md border border-border-strong bg-surface-elevated px-3 py-2 text-xs text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
                >
                  <option value="NONE" disabled={mode !== 'PAPER'}>
                    None (Paper Simulation Only)
                  </option>
                  <option value="STORED">Encrypted Stored Key &amp; Secret</option>
                  <option value="ENV">Server Env Var Prefix</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="acct-recv-window"
                  className="block text-xs font-medium text-text-secondary mb-1"
                >
                  Recv Window (ms)
                </label>
                <input
                  id="acct-recv-window"
                  type="number"
                  min={1000}
                  max={60000}
                  step={500}
                  value={recvWindow}
                  onChange={(e) => setRecvWindow(Number(e.target.value))}
                  className="w-full rounded-md border border-border-strong bg-surface-elevated px-3 py-2 text-xs font-mono tabular-nums text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
                />
              </div>
            </div>

            {credentialSource === 'STORED' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label
                    htmlFor="acct-api-key"
                    className="block text-xs font-medium text-text-secondary mb-1"
                  >
                    Bybit API Key
                    {isEdit && editingAccount?.apiKeyMasked && (
                      <span className="ml-1.5 font-mono text-[10px] text-text-muted">
                        ({editingAccount.apiKeyMasked})
                      </span>
                    )}
                  </label>
                  <input
                    id="acct-api-key"
                    type="text"
                    autoComplete="off"
                    value={apiKey}
                    onChange={(e) => setApiKey(e.target.value)}
                    placeholder={
                      isEdit && editingAccount?.hasCredentials
                        ? 'Leave blank to keep stored key'
                        : 'Paste Bybit V5 API Key'
                    }
                    className="w-full rounded-md border border-border-strong bg-surface-elevated px-3 py-2 text-xs font-mono text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[40px]"
                  />
                </div>

                <div>
                  <label
                    htmlFor="acct-api-secret"
                    className="block text-xs font-medium text-text-secondary mb-1"
                  >
                    Bybit API Secret
                  </label>
                  <input
                    id="acct-api-secret"
                    type="password"
                    autoComplete="new-password"
                    value={apiSecret}
                    onChange={(e) => setApiSecret(e.target.value)}
                    placeholder={
                      isEdit && editingAccount?.hasCredentials
                        ? 'Leave blank to keep stored secret'
                        : 'Paste Bybit V5 API Secret'
                    }
                    className="w-full rounded-md border border-border-strong bg-surface-elevated px-3 py-2 text-xs font-mono text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[40px]"
                  />
                </div>
              </div>
            )}

            {credentialSource === 'ENV' && (
              <div>
                <label
                  htmlFor="acct-env-prefix"
                  className="block text-xs font-medium text-text-secondary mb-1"
                >
                  Environment Variable Prefix
                </label>
                <input
                  id="acct-env-prefix"
                  type="text"
                  value={envPrefix}
                  onChange={(e) => setEnvPrefix(e.target.value.toUpperCase())}
                  placeholder="BYBIT_SUB1"
                  className="w-full rounded-md border border-border-strong bg-surface-elevated px-3 py-2 text-xs font-mono text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[40px]"
                />
                <p className="mt-1 text-[11px] text-text-muted">
                  Reads <span className="font-mono">{envPrefix || 'PREFIX'}_API_KEY</span> and{' '}
                  <span className="font-mono">{envPrefix || 'PREFIX'}_API_SECRET</span> from server env.
                </p>
              </div>
            )}
          </div>

          {/* Paper Equity & Initial Strategy Configuration */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {mode === 'PAPER' && (
              <div>
                <label
                  htmlFor="acct-paper-equity"
                  className="block text-xs font-medium text-text-secondary mb-1"
                >
                  Initial Paper Equity (USDT)
                </label>
                <input
                  id="acct-paper-equity"
                  type="number"
                  min={500}
                  max={100000000}
                  step={500}
                  value={initialPaperEquity}
                  onChange={(e) => setInitialPaperEquity(Number(e.target.value))}
                  className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs font-mono tabular-nums text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
                />
              </div>
            )}

            {!isEdit && (
              <div>
                <label
                  htmlFor="acct-preset"
                  className="block text-xs font-medium text-text-secondary mb-1"
                >
                  Initial Strategy Preset
                </label>
                <select
                  id="acct-preset"
                  value={preset}
                  onChange={(e) => setPreset(e.target.value as PresetName)}
                  className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
                >
                  <option value="8Sleeve_Dual">8-Sleeve Dual (Keltner + Supertrend)</option>
                  <option value="4Coin_Keltner">4-Coin Keltner Breakout Only</option>
                </select>
              </div>
            )}
          </div>

          {!isEdit && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label
                  htmlFor="acct-risk-profile"
                  className="block text-xs font-medium text-text-secondary mb-1"
                >
                  Risk Profile
                </label>
                <select
                  id="acct-risk-profile"
                  value={riskProfile}
                  onChange={(e) =>
                    setRiskProfile(e.target.value as 'BALANCED' | 'AGGRESSIVE' | 'CUSTOM')
                  }
                  className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
                >
                  <option value="BALANCED">Balanced (6% Risk / 5x Max Lev)</option>
                  <option value="AGGRESSIVE">Aggressive (10% Risk / 8x Max Lev)</option>
                </select>
              </div>

              <div>
                <label
                  htmlFor="acct-order-mode"
                  className="block text-xs font-medium text-text-secondary mb-1"
                >
                  Execution Algorithm
                </label>
                <select
                  id="acct-order-mode"
                  value={orderMode}
                  onChange={(e) => setOrderMode(e.target.value as OrderMode)}
                  className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-xs text-text-primary focus:border-accent-primary focus:outline-none min-h-[40px]"
                >
                  <option value="POST_ONLY_LIMIT">Post-Only Limit (Maker)</option>
                  <option value="POST_ONLY_CHASE">Post-Only Chase BBO</option>
                  <option value="TWAP_SLICE">TWAP Sliced Execution</option>
                  <option value="MARKET">Market Immediate</option>
                </select>
              </div>
            </div>
          )}

          {needsMainnetConfirm && (
            <div className="rounded-lg border border-semantic-red/40 bg-semantic-red-muted/40 p-3 space-y-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-semantic-red">
                <ShieldAlert className="h-4 w-4 shrink-0" />
                <span>Mainnet Live Execution Authorization Required</span>
              </div>
              <label
                htmlFor="acct-mainnet-confirm"
                className="block text-[11px] text-text-secondary"
              >
                Type <span className="font-mono font-semibold text-text-primary">ENABLE MAINNET</span> to confirm real-funds trading on this Bybit account.
              </label>
              <input
                id="acct-mainnet-confirm"
                type="text"
                value={confirmationText}
                onChange={(e) => setConfirmationText(e.target.value)}
                placeholder="ENABLE MAINNET"
                className="w-full rounded-md border border-semantic-red/40 bg-surface px-3 py-2 text-xs font-mono text-text-primary focus:border-semantic-red focus:outline-none min-h-[38px]"
              />
            </div>
          )}

          {error && (
            <p
              role="alert"
              className="rounded-md border border-semantic-red/40 bg-semantic-red-muted px-3 py-2 text-xs text-semantic-red"
            >
              {error}
            </p>
          )}

          <div className="flex items-center justify-end gap-2.5 pt-1">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="rounded-md border border-border-strong bg-surface px-4 py-2 text-xs font-medium text-text-primary hover:bg-surface-hover transition-colors min-h-[44px] sm:min-h-[40px] whitespace-nowrap"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-white hover:bg-accent-primary-hover disabled:opacity-50 transition-colors min-h-[44px] sm:min-h-[40px] whitespace-nowrap"
            >
              {submitting
                ? isEdit
                  ? 'Saving...'
                  : 'Creating Account...'
                : isEdit
                  ? 'Save Changes'
                  : 'Add Account'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
