// LarpCode egress facade. The server-owned EgressService is the only tunnel
// owner; this module keeps the stable import path used by server handlers.
export * as LarpcodeEgress from "./larpcode-egress.js"

export {
  applyEgressMode,
  burnCurrentEgressIp,
  clearBurnedEgressIps,
  egressOwner,
  getBurnedIps,
  getClientDescriptor,
  getEgressState,
  getIpUsage,
  getRotationHistory,
  previewEgressRoute,
  readinessEgress,
  rotateEgress,
  setupEgress,
  shutdownEgressService,
  startEgressService,
  stopEgress,
  testEgress,
  waitEgressReady,
  type EgressOperationResult,
  type EgressProbeResult,
  type EgressReadiness,
  type ReadinessItem,
  type RotateEgressOptions,
  type RotationOutcome,
  type RoutePreview,
} from "./larpcode-egress-service.js"
