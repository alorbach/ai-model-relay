# Documentation

AI Model Relay is one local REST API in front of many AI providers: subscription CLIs (Codex, Grok, Cursor Agent, Antigravity), API-key providers (Claude, xAI, any OpenAI-compatible endpoint), and local engines (ASR, image, upscale, music analysis). The project [README](../README.md) explains why and gives a quick start.

- [Architecture](architecture.md): tray app, local HTTP server, backend drivers, routing, cached diagnostics, state files, and the Gateway handoff.
- [Local Bridge API](local-bridge-api.md): every route, payload, and response, including routing defaults, the chat and media `max_tokens` policy, and live job artifacts.
- [Gateway Integration](gateway-integration.md): the production browser-mediated flow with the Alorbach AI Subscription Gateway.
- [Configuration](configuration.md): environment variables for every provider and local engine.
- [Render upload storage primitive](render-upload-store.md): developer notes for the private chunk store, currently unconnected to HTTP/jobs, including trust-root permissions, recovery and limits.
- [Persistent render job metadata](render-job-store.md): the unconnected job-store foundation, idempotency, private-root assumptions, crash recovery and permanent expiry tombstones.
- [Internal file-based NVENC encoder](render-file-encode.md): the unconnected streaming file worker, coordinator/private-root contract, disk limits, publication and termination evidence.
- [Blender CUDA sandbox service](render-blender-sandbox.md): operator opt-in, paired 202/poll/cancel/PNG API, shared in-process GPU queue, limits and termination/quarantine evidence.
- [Internal queue handles and GPU recovery](job-manager-enqueue.md): in-process enqueue/cancellation handles, GPU quarantine and supervised recovery; no external async job API or durable queue.
- [Private render workspaces and artifacts](render-artifact-store.md): the unconnected storage foundation, logical reservations, worker/reader leases, private-root requirements and crash recovery.
- [Operations](operations.md): status page, providers and routing, local engines, diagnostics, screenshots, builds, releases, and common failures.
- [Implementation plans](plans/README.md): the numbered plan backlog. Work one plan at a time.

The small standalone developer example lives in [../examples/http-app](../examples/http-app/README.md).
