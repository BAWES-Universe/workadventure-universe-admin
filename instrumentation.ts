import * as Sentry from "@sentry/nextjs";

let missingAnalyticsKeyLogged = false;

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (!process.env.POSTHOG_API_KEY?.trim() && !missingAnalyticsKeyLogged) {
      missingAnalyticsKeyLogged = true;
      console.info("[Apps] POSTHOG_API_KEY is missing. Orbit will keep its own records without sending App events to PostHog.");
    }
    await import("./sentry.server.config");
    // The Instant credit door opens on the funding books. A failure here leaves it shut (no Instant run starts), never the server down.
    try {
      const { wireInstantFunds } = await import("./lib/funding/instant-funds");
      wireInstantFunds();
    } catch (error) {
      console.error("[Funding] Could not wire the Instant credit books:", error instanceof Error ? error.message : "unknown");
    }
    // Connections the release before wrote with no kind are given one now, so their price never follows a setup changed later
    // (lib/provider-apps/connect-kind.ts). In the background: a failure here never holds up or takes down the server.
    try {
      const { freezeConnectKinds } = await import("./lib/provider-apps/connect-kind");
      void freezeConnectKinds().catch((error) => console.error("[Apps] Could not give older connections their kind:", error instanceof Error ? error.message : "unknown"));
    } catch (error) {
      console.error("[Apps] Could not give older connections their kind:", error instanceof Error ? error.message : "unknown");
    }
    // The rooms on the old outside map move to our own copy of it, once that copy is published (lib/old-map-move.ts).
    // In the background: a failure here never holds up or takes down the server.
    try {
      const { startOldMapMove } = await import("./lib/old-map-move");
      startOldMapMove();
    } catch (error) {
      console.error("[OldMap] Could not start the move:", error instanceof Error ? error.message : "unknown");
    }
    // Code jobs look after themselves: one that outlives its deadline or its process is ended and its workspace deleted by this timer,
    // so nothing depends on another service remembering to ask. A failure here never takes the server down.
    try {
      const { startCodeJobSweep } = await import("./lib/workbench/timer");
      startCodeJobSweep();
    } catch (error) {
      console.error("[CodeJob] Could not start the sweep:", error instanceof Error ? error.message : "unknown");
    }
    // What a Discover hold, release or an older Orbit running beside this one left half done is finished by this timer, so no listing waits for
    // somebody to read the check queue. A failure here never takes the server down.
    try {
      const { startDiscoverSweep } = await import("./lib/discover-sweep");
      startDiscoverSweep();
    } catch (error) {
      console.error("[Discover] Could not start the sweep:", error instanceof Error ? error.message : "unknown");
    }
    // Every signed-in account has a maker page: accounts without one are given theirs at start and on a timer
    try {
      const { startMakerPageSweep } = await import("./lib/discover-makers");
      startMakerPageSweep();
    } catch (error) {
      console.error("[Discover] Could not start maker pages:", error instanceof Error ? error.message : "unknown");
    }
    try {
      const { startFilePreviewSweep } = await import("./lib/file-preview");
      startFilePreviewSweep();
    } catch {
      console.error("[Drive] Could not start the file preview sweep");
    }
    // Deleted files whose 30 days passed leave by this timer. A failure here never takes the server down.
    try {
      const { startDriveSweep } = await import("./lib/drive-trash");
      startDriveSweep();
    } catch (error) {
      console.error("[Drive] Could not start the sweep:", error instanceof Error ? error.message : "unknown");
    }
    try {
      const { startBrickReportSweep } = await import("./lib/report-triage");
      startBrickReportSweep();
    } catch {
      console.error("[Brick reports] Could not start the sweep.");
    }
    try {
      const { startDiscoverCaseAlerts } = await import("./lib/discover-case-alerts");
      startDiscoverCaseAlerts();
    } catch {
      console.error("[Discover] Could not start case alerts.");
    }
    // The files of deleted team copies and Universes (and of team copies whose write never landed) leave the bucket by this timer, not only
    // when somebody next deletes something. A failure here never takes the server down.
    try {
      const { startPreviews } = await import("./lib/version-previews");
      startPreviews();
      const { startLibrarySweep } = await import("./lib/library-sweep");
      startLibrarySweep();
    } catch (error) {
      console.error("[Library] Could not start the sweep:", error instanceof Error ? error.message : "unknown");
    }
    // Decisions have their own clock. A delayed or unavailable check cannot delay publishing or the repair sweep.
    try {
      const { startDecisionRunner } = await import("./lib/decisions/runner");
      startDecisionRunner();
    } catch {
      console.warn("[Decisions] runner_start_failed");
    }
    // The voice check's decision log rows older than the window a super admin chose are taken by this timer (an empty window keeps every row).
    // A failure here never takes the server down.
    try {
      const { startVoiceSweep } = await import("./lib/voice-sweep");
      startVoiceSweep();
    } catch (error) {
      console.error("[Voice] Could not start the log sweep:", error instanceof Error ? error.message : "unknown");
    }
    // The notes of Forgets a bot server reported go once they are an hour old, also when no later report comes
    try {
      const { startForgetNotesSweep } = await import("./lib/forget-notes-sweep");
      startForgetNotesSweep();
    } catch (error) {
      console.error("[Forget notes] Could not start the sweep:", error instanceof Error ? error.message : "unknown");
    }
  }
  if (process.env.NEXT_RUNTIME === "edge") {
    await import("./sentry.edge.config");
  }
}

export const onRequestError = Sentry.captureRequestError;
