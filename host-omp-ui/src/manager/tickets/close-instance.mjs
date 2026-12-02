// close-instance ticket: close a live instance without taking the manager down.
// With a survivor the browser moves to it; closing the last instance launches
// one keepalive omp, waits for its registration, and only then shuts the old
// one down.

export async function closeInstanceTicket({ station, client, command, newSession, waiters, keepaliveCwd }) {
  const requestId = command.requestId;
  const target = station.agentById(command.instanceId);
  if (!target) {
    station.result(client, requestId, false, "instance_gone");
    return;
  }

  if (station.agentCount() > 1) {
    const survivor = station.firstAgent(command.instanceId);
    station.moveClients(command.instanceId, survivor?.instanceId);
    station.shutdown(target, requestId);
    station.publish();
    station.result(client, requestId, true);
    return;
  }

  if (typeof newSession !== "function") {
    station.result(client, requestId, false, "unavailable");
    return;
  }

  // One microtask hop keeps the launch out of the message handler itself.
  await Promise.resolve();
  const outcome = await newSession({ cwd: keepaliveCwd }, (launchId) => waiters.waitForLaunch(launchId));
  if (!outcome?.ok) {
    station.result(client, requestId, false, outcome?.code || "launch_failed", outcome?.message);
    return;
  }

  // `newSession` answers only once the keepalive has registered, so its
  // instance id names a live agent: no second wait, and no poll to clean up.
  const keepalive = station.agentById(outcome.instanceId);
  if (!keepalive || keepalive.instanceId === command.instanceId) {
    station.result(client, requestId, false, "registration_failed");
    return;
  }

  station.moveClients(command.instanceId, keepalive.instanceId);
  if (client.selected !== keepalive.instanceId) station.select(client, keepalive.instanceId);
  station.shutdown(target, requestId);
  station.publish();
  station.result(client, requestId, true);
}
