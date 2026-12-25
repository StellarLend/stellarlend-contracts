import { useState, useCallback, useEffect, useRef } from 'react';


interface ShareRaffleProps {
  title: string;
  text: string;
  url: string;
}

const TOAST_DURATION_MS = 3000;

export function ShareRaffle({ title, text, url }: ShareRaffleProps) {
  const [toast, setToast] = useState<string | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearToastTimer = useCallback(() => {
    if (toastTimerRef.current !== null) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
  }, []);

  // Clear any pending toast timer on unmount so it cannot call setToast
  // on an unmounted component.
  useEffect(() => clearToastTimer, [clearToastTimer]);

  const showToast = useCallback(
    (message: string) => {
      // Reset the timer on repeated clicks instead of stacking timeouts.
      clearToastTimer();
      setToast(message);
      toastTimerRef.current = setTimeout(() => {
        toastTimerRef.current = null;
        setToast(null);
      }, TOAST_DURATION_MS);
    },
    [clearToastTimer],
  );

  const copyToClipboard = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(url);
      showToast('Link copied!');
    } catch {
      showToast('Could not copy link');
    }
  }, [showToast, url]);

  const handleShare = useCallback(async () => {
    if (navigator.share) {
      try {
        await navigator.share({ title, text, url });
      } catch (error) {
        if (
          error instanceof DOMException &&
          error.name === 'AbortError'
        ) {
          // User dismissed the share sheet; stay silent.
          return;
        }
        // Any other share failure falls back to copying the link.
        await copyToClipboard();
      }
    } else {
      await copyToClipboard();
    }
  }, [copyToClipboard, title, text, url]);

  return (
    <div>
      <button onClick={handleShare}>Share</button>
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
