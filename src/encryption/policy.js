// When is a seek response encrypted? One rule, decided by which URL the caller
// used -- never by which service is being called:
//
//   Direct door   /dpe/v2/seek            the state's own (Java app) URL, not
//                                         through the central APISIX gateway.
//                                         Never encrypted.
//   Gateway door  /dpe/internal/v2/seek   reached only through the central
//                                         APISIX (the only holder of the API
//                                         key). Encrypted by default;
//                                         GATEWAY_RESPONSE_ENCRYPTION=false
//                                         turns it off for this deployment.
//
// One deliberate exception, not decided here: the SD-JWT credential service
// encrypts its own response with the public key the CALLER sends inside the
// request (responseEncryption.publicKey). That is the caller explicitly asking
// for an encrypted answer, so it is encrypted on both doors regardless of the
// above (syncHandler.js leaves an already-encrypted body untouched).

// Only an explicit "false" turns gateway encryption off. Unset, empty, or a
// typo like "flase" all leave it ON, so a configuration mistake can never
// silently downgrade the central path to plaintext.
function gatewayEncryptionEnabled() {
  return String(process.env.GATEWAY_RESPONSE_ENCRYPTION ?? '').trim().toLowerCase() !== 'false';
}

function shouldEncrypt({ isGateway }) {
  return Boolean(isGateway) && gatewayEncryptionEnabled();
}

// Lines for the startup banner (src/index.js).
function startupLines() {
  const lines = [
    gatewayEncryptionEnabled()
      ? '  Response encryption:    direct door = never | gateway door = ON (turn off with GATEWAY_RESPONSE_ENCRYPTION=false)'
      : '  Response encryption:    direct door = never | gateway door = OFF (GATEWAY_RESPONSE_ENCRYPTION=false -- plaintext passes through the gateway)',
  ];
  // The old switch used to control the direct door. It is ignored now; say so
  // loudly rather than let anyone believe it still does something.
  if (process.env.USE_RESPONSE_ENCRYPTION !== undefined) {
    lines.push('  [config] USE_RESPONSE_ENCRYPTION is set but no longer used: the direct door never encrypts. Use GATEWAY_RESPONSE_ENCRYPTION for the gateway door.');
  }
  return lines;
}

module.exports = { shouldEncrypt, gatewayEncryptionEnabled, startupLines };
