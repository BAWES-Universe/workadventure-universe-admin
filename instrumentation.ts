import * as Sentry from "@sentry/nextjs";
import { reportFailure } from "@/lib/report-failure";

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
      reportFailure("instrumentation", "Could not wire the Instant credit books", error);
    }
    // Connections the release before wrote with no kind are given one now, so their price never follows a setup changed later
    // (lib/provider-apps/connect-kind.ts). In the background: a failure here never holds up or takes down the server.
    try {
      const { freezeConnectKinds } = await import("./lib/provider-apps/connect-kind");
      void freezeConnectKinds().catch((error) => {
        console.error("[Apps] Could not give older connections their kind:", error instanceof Error ? error.message : "unknown");
        reportFailure("instrumentation", "Could not give older connections their kind", error);
      });
    } catch (error) {
      console.error("[Apps] Could not give older connections their kind:", error instanceof Error ? error.message : "unknown");
      reportFailure("instrumentation", "Could not give older connections their kind", error);
    }
    // Code jobs look after themselves: one that outlives its deadline or its process is ended and its workspace deleted by this timer,
    // so nothing depends on another service remembering to ask. A failure here never takes the server down.
    try {
      const { startCodeJobSweep } = await import("./lib/workbench/timer");
      startCodeJobSweep();
    } catch (error) {
      console.error("[CodeJob] Could not start the sweep:", error instanceof Error ? error.message : "unknown");
      reportFailure("instrumentation", "Could not start the code job sweep", error);
    }
    // What a Discover hold, release or an older Orbit running beside this one left half done is finished by this timer, so no listing waits for
    // somebody to read the check queue. A failure here never takes the server down.
    try {
      const { startDiscoverSweep } = await import("./lib/discover-sweep");
      startDiscoverSweep();
    } catch (error) {
      console.error("[Discover] Could not start the sweep:", error instanceof Error ? error.message : "unknown");
      reportFailure("instrumentation", "Could not start the Discover sweep", error);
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
      reportFailure('instrumentation', '[Drive] Could not start the sweep', error);
    }
    try {
      const { startDiscoverCaseAlerts } = await import("./lib/discover-case-alerts");
      startDiscoverCaseAlerts();
    } catch (error) {
      console.error("[Discover] Could not start case alerts.");
      reportFailure("instrumentation", "Could not start Discover case alerts", error);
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
      reportFailure("instrumentation", "Could not start the library sweep", error);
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
      reportFailure('instrumentation', '[Voice] Could not start the log sweep', error);
    }
    // Who met whom is kept 90 days: this timer deletes what is older. A failure here never takes the server down.
    try {
      const { startPeopleMetSweep } = await import("./lib/people-met-sweep");
      startPeopleMetSweep();
    } catch (error) {
      console.error("[People met] Could not start the sweep:", error instanceof Error ? error.message : "unknown");
    }
    // The notes of Forgets a bot server reported go once they are an hour old, also when no later report comes
    try {
      const { startForgetNotesSweep } = await import("./lib/forget-notes-sweep");
      startForgetNotesSweep();
    } catch (error) {
      console.error("[Forget notes] Could not start the sweep:", error instanceof Error ? error.message : "unknown");
      reportFailure('instrumentation', '[Forget notes] Could not start the sweep', error);
    }
  }
  if (process.env.NEXT_RUNTIME === "edge") {
    await import("./sentry.edge.config");
  }
}

export const onRequestError = Sentry.captureRequestError;
