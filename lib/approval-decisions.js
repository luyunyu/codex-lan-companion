const basicDecisions = ["accept", "decline", "acceptForSession"];
const commandDecisions = [...basicDecisions, "cancel"];

// Structured amendments can change future policy. They require Desktop's
// full explanation and must never be converted to session-wide permission.
export function approvalChoices(request) {
  const params = request.params || request;
  const supplied = params.availableDecisions ?? params.available_decisions;
  const supported = request.method === "item/permissions/requestApproval" ? basicDecisions : commandDecisions;
  const options = Array.isArray(supplied) ? supplied : basicDecisions;
  const availableDecisions = options.filter((value) => supported.includes(value));
  return { availableDecisions, hasAdditionalDecisions: availableDecisions.length !== options.length };
}

export function approvalResult(request, decision) {
  if (!approvalChoices(request).availableDecisions.includes(decision)) {
    throw Object.assign(new Error("This decision is not available for the current request."), { status: 409 });
  }
  if (request.method === "item/permissions/requestApproval") {
    return { permissions: decision === "decline" ? {} : request.params.permissions,
      scope: decision === "acceptForSession" ? "session" : "turn" };
  }
  return { decision };
}
