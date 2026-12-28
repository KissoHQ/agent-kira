// How long a connection without a request stays open. Longer than what the reverse proxy waits, 90
// seconds for Traefik: a proxy that sends a request on a connection being closed gets an error, which
// the person sees. Node.js closes it after 5 seconds by default.
export const keepAliveBehindProxyMs = 100_000;

const idleCheckMs = 100;

// Takes no new request, and resolves once those in progress are answered. A connection that a proxy
// keeps open is closed as soon as it has no request left: Node.js only closes those idle at once.
export function closeServer(server: {
  close: (onClosed: () => void) => unknown;
  closeIdleConnections?: () => void;
}): Promise<void> {
  return new Promise((resolve) => {
    const closing = setInterval(() => server.closeIdleConnections?.(), idleCheckMs);
    server.close(() => {
      clearInterval(closing);
      resolve();
    });
  });
}
