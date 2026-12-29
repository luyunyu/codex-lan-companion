// Only an explicit rejection or a failed connection before dispatch permits
// another transport to submit the same user input.
function desktopRouteUnavailable(error) {
  return error?.desktopIpcUnavailable === true
    || /^(no-client-found|request-version-mismatch|method-not-found|thread-role-timeout(?::.*)?)$/.test(error?.message || "");
}

export async function deliverThreadInput({ threadId, input, settings, steer, expectedTurnId, allowQueue,
  localFirst, sendDesktop, validateLocal, openLocal, openLegacyOwner, assertHome, steerShared, startQueuedTurn }) {
  let desktopError;
  async function tryDesktop() {
    await assertHome();
    try {
      const response = await sendDesktop();
      const result = response?.result?.result ?? response?.result;
      return { mode: "desktop-ipc", turnId: result?.turn?.id || result?.turnId || null };
    } catch (error) {
      if (!desktopRouteUnavailable(error)) throw error;
      desktopError = error;
      return null;
    }
  }

  if (!localFirst) {
    const result = await tryDesktop();
    if (result) return result;
  }

  let client;
  try {
    await validateLocal?.(desktopError);
    // A shared owner can accept steering without starting a second CLI or
    // attempting to resume the conversation on that process.
    if (steer && !localFirst) {
      const turnId = await steerShared?.();
      if (turnId) return { mode: "app-server-shared", turnId };
    }
    client = await openLocal(desktopError);
    try {
      await client.resumeThread(threadId);
    } catch (error) {
      // Resume never submits input. Another writer can consume the persistent
      // queue even if it has no legacy Desktop IPC receiver.
      if (!/\balready has an active writer\b/i.test(error.message)) throw error;
      if (!desktopError) {
        const result = await tryDesktop();
        if (result) return result;
      }
      await assertHome();
      if (steer) {
        const turnId = localFirst && await steerShared?.();
        if (turnId) return { mode: "app-server-shared", turnId };
        if (!allowQueue) {
          throw Object.assign(new Error("Cannot reach the running turn. You can queue this message for a later turn."), { status: 409, canQueue: true });
        }
        await assertHome();
      }
      if (Object.keys(settings).length) {
        throw Object.assign(new Error("Queued messages use the conversation's current model and reasoning effort. Select Use current to send."), { status: 409 });
      }
      const queuedSubmissionId = await client.queueTurn(threadId, input);
      if (!steer && startQueuedTurn) {
        const turnId = await startQueuedTurn(queuedSubmissionId);
        if (turnId) return { mode: "app-server-shared", turnId };
      }
      return { mode: "app-server-queue", queuedSubmissionId, turnId: null };
    }

    await assertHome();
    if (steer) {
      if (expectedTurnId && client.active.get(threadId) !== expectedTurnId) {
        throw Object.assign(new Error("The active turn changed. Refresh the conversation."), { status: 409 });
      }
      const result = await client.steerTurn(threadId, input);
      return { mode: "app-server", turnId: result.turnId || null };
    }
    if (client.active.has(threadId)) {
      throw Object.assign(new Error("This conversation already has an active turn. Use the running turn to add a message."), { status: 409 });
    }
    const result = await client.startTurn(threadId, input, settings);
    return { mode: "app-server", turnId: result.turn?.id || null };
  } catch (error) {
    if (localFirst || steer || !error.needsDesktopOwner || !openLegacyOwner
      || !/^(no-client-found|thread-role-timeout)/.test(desktopError?.message || "")) throw error;
    await assertHome();
    await openLegacyOwner();
    const result = await tryDesktop();
    if (!result) throw desktopError;
    return result;
  } finally {
    if (client && !client.active.size && !client.pendingThreadPreviews?.size) await client.close();
  }
}
