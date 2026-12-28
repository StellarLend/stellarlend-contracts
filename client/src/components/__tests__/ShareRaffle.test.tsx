import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { ShareRaffle } from '../ShareRaffle';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('ShareRaffle', () => {
  it('calls navigator.share when available', async () => {
    const share = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { share, clipboard: { writeText: vi.fn() } });

    render(<ShareRaffle title="Test" text="Test text" url="https://example.com" />);

    await act(async () => {
      fireEvent.click(screen.getByText('Share'));
    });

    expect(share).toHaveBeenCalledWith({
      title: 'Test',
      text: 'Test text',
      url: 'https://example.com',
    });
  });

  it('falls back to clipboard when navigator.share is not available', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { share: undefined, clipboard: { writeText } });

    render(<ShareRaffle title="Test" text="Test text" url="https://example.com" />);

    await act(async () => {
      fireEvent.click(screen.getByText('Share'));
    });

    expect(writeText).toHaveBeenCalledWith('https://example.com');
  });

  it('shows toast after clipboard copy', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { share: undefined, clipboard: { writeText } });

    render(<ShareRaffle title="Test" text="Test text" url="https://example.com" />);

    await act(async () => {
      fireEvent.click(screen.getByText('Share'));
    });

    expect(screen.getByText('Link copied!')).toBeDefined();
  });

  it('handles AbortError when user dismisses share sheet', async () => {
    const share = vi
      .fn()
      .mockRejectedValue(
        new DOMException('The user aborted a request.', 'AbortError'),
      );
    vi.stubGlobal('navigator', { share, clipboard: { writeText: vi.fn() } });

    render(<ShareRaffle title="Test" text="Test text" url="https://example.com" />);

    await act(async () => {
      fireEvent.click(screen.getByText('Share'));
    });

    expect(share).toHaveBeenCalled();
    expect(screen.queryByText('Link copied!')).toBeNull();
  });

  it('clears timer on unmount', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { share: undefined, clipboard: { writeText } });

    const { unmount } = render(
      <ShareRaffle title="Test" text="Test text" url="https://example.com" />,
    );

    await act(async () => {
      fireEvent.click(screen.getByText('Share'));
    });
    expect(screen.getByText('Link copied!')).toBeDefined();
    expect(vi.getTimerCount()).toBe(1);

    unmount();
    expect(vi.getTimerCount()).toBe(0);

    // Advancing past the toast duration must not update state after unmount.
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shows error when clipboard rejects', async () => {
    const writeText = vi
      .fn()
      .mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'));
    vi.stubGlobal('navigator', { share: undefined, clipboard: { writeText } });

    render(<ShareRaffle title="Test" text="Test text" url="https://example.com" />);

    await act(async () => {
      fireEvent.click(screen.getByText('Share'));
    });

    expect(writeText).toHaveBeenCalledWith('https://example.com');
    expect(screen.getByText('Could not copy link')).toBeDefined();
    expect(screen.queryByText('Link copied!')).toBeNull();
  });

  it('falls back to clipboard when share fails', async () => {
    const share = vi.fn().mockRejectedValue(new Error('share unavailable'));
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { share, clipboard: { writeText } });

    render(<ShareRaffle title="Test" text="Test text" url="https://example.com" />);

    await act(async () => {
      fireEvent.click(screen.getByText('Share'));
    });

    expect(share).toHaveBeenCalled();
    expect(writeText).toHaveBeenCalledWith('https://example.com');
    expect(screen.getByText('Link copied!')).toBeDefined();
  });

  it('shows error when share fails and clipboard fallback rejects', async () => {
    const share = vi.fn().mockRejectedValue(new Error('share unavailable'));
    const writeText = vi
      .fn()
      .mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'));
    vi.stubGlobal('navigator', { share, clipboard: { writeText } });

    render(<ShareRaffle title="Test" text="Test text" url="https://example.com" />);

    await act(async () => {
      fireEvent.click(screen.getByText('Share'));
    });

    expect(screen.getByText('Could not copy link')).toBeDefined();
  });

  it('abort is silent', async () => {
    const share = vi
      .fn()
      .mockRejectedValue(
        new DOMException('The user aborted a request.', 'AbortError'),
      );
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { share, clipboard: { writeText } });

    render(<ShareRaffle title="Test" text="Test text" url="https://example.com" />);

    await act(async () => {
      fireEvent.click(screen.getByText('Share'));
    });

    expect(share).toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    expect(screen.queryByText('Link copied!')).toBeNull();
    expect(screen.queryByText('Could not copy link')).toBeNull();
  });

  it('second click resets timer', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { share: undefined, clipboard: { writeText } });

    render(<ShareRaffle title="Test" text="Test text" url="https://example.com" />);

    await act(async () => {
      fireEvent.click(screen.getByText('Share'));
    });
    expect(screen.getByText('Link copied!')).toBeDefined();
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(2000);
    });

    await act(async () => {
      fireEvent.click(screen.getByText('Share'));
    });
    // Still a single timer: the first timeout was cleared, not stacked.
    expect(vi.getTimerCount()).toBe(1);

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(screen.getByText('Link copied!')).toBeDefined();

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText('Link copied!')).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
