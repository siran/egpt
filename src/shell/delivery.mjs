// The transcript line for a send that spine-link.mjs's send() refused.
export function notDeliveredMessage(wasConnected) {
  return wasConnected
    ? '⚠ not delivered: send failed while connected to the spine — see editor logs'
    : '⚠ not delivered: spine is not connected (up to ~60s after a fresh start)';
}
