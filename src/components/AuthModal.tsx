import React, { useState } from 'react';
import { KeyRound, Lock, X } from 'lucide-react';
import type { AuthStatus } from '../../shared/schemas/trading';

interface AuthModalProps {
  open: boolean;
  authStatus: AuthStatus;
  onClose: () => void;
  onSubmit: (mode: 'setup' | 'login', passcode: string) => Promise<{ ok: boolean; error?: string }>;
}

export const AuthModal: React.FC<AuthModalProps> = ({ open, authStatus, onClose, onSubmit }) => {
  const [passcode, setPasscode] = useState('');
  const [confirmPasscode, setConfirmPasscode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  if (!open) return null;

  const isSetup = !authStatus.configured;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);

    if (passcode.trim().length < 6) {
      setErrorMsg('Passcode must be at least 6 characters.');
      return;
    }
    if (isSetup && passcode !== confirmPasscode) {
      setErrorMsg('Passcodes do not match.');
      return;
    }

    setSubmitting(true);
    const res = await onSubmit(isSetup ? 'setup' : 'login', passcode);
    setSubmitting(false);

    if (!res.ok) {
      setErrorMsg(res.error ?? 'Authentication failed.');
      return;
    }
    setPasscode('');
    setConfirmPasscode('');
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-surface/80 backdrop-blur-sm p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-modal-title"
    >
      <div className="w-full max-w-md max-h-[90dvh] overflow-y-auto rounded-xl border border-border-strong bg-surface-elevated p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-accent-primary/15 text-accent-primary">
              {isSetup ? <KeyRound className="h-4 w-4" /> : <Lock className="h-4 w-4" />}
            </div>
            <div>
              <h2 id="auth-modal-title" className="text-base font-semibold text-text-primary">
                {isSetup ? 'Claim Operator Passcode' : 'Unlock Write Controls'}
              </h2>
              <p className="text-xs text-text-muted mt-0.5">
                {isSetup
                  ? 'Set a one-time operator passcode to protect config edits, mode switches, and kill switch.'
                  : 'Enter your operator passcode (or APP_AUTH_SECRET) to authorize write actions.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close authentication modal"
            className="rounded-md p-1.5 text-text-muted hover:bg-surface-hover hover:text-text-primary transition-colors min-h-[44px] min-w-[44px] sm:min-h-[36px] sm:min-w-[36px] flex items-center justify-center shrink-0"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="mt-4 space-y-3">
          <div>
            <label htmlFor="operator-passcode" className="block text-xs font-medium text-text-secondary mb-1.5">
              {isSetup ? 'New Operator Passcode (min 6 chars)' : 'Operator Passcode'}
            </label>
            <input
              id="operator-passcode"
              type="password"
              autoFocus
              value={passcode}
              onChange={(e) => setPasscode(e.target.value)}
              placeholder="Enter passcode"
              className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-sm text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[42px]"
            />
          </div>

          {isSetup && (
            <div>
              <label htmlFor="confirm-passcode" className="block text-xs font-medium text-text-secondary mb-1.5">
                Confirm Passcode
              </label>
              <input
                id="confirm-passcode"
                type="password"
                value={confirmPasscode}
                onChange={(e) => setConfirmPasscode(e.target.value)}
                placeholder="Re-enter passcode"
                className="w-full rounded-md border border-border-strong bg-surface px-3 py-2 text-sm text-text-primary placeholder:text-text-muted focus:border-accent-primary focus:outline-none min-h-[42px]"
              />
            </div>
          )}

          {errorMsg && (
            <p role="alert" className="text-xs text-semantic-red">
              {errorMsg}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-border-subtle bg-surface px-4 py-2 text-xs font-medium text-text-secondary hover:bg-surface-hover transition-colors min-h-[44px] sm:min-h-[40px]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className="rounded-md bg-accent-primary px-4 py-2 text-xs font-semibold text-text-primary hover:bg-accent-primary-hover disabled:opacity-50 transition-colors min-h-[44px] sm:min-h-[40px]"
            >
              {submitting ? 'Verifying...' : isSetup ? 'Claim & Unlock' : 'Unlock Controls'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
