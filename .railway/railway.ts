import { defineRailway, project, service, volume } from "railway/iac";
// Railway service settings (Infrastructure as Code). Replaced railway.toml on 2026-12-23,
// because Railway stops reading Config as Code files on 2027-01-01.
// Setup once: `npm --prefix .railway ci`. Preview: `railway config plan`. Apply: `railway config apply`.
// Variables are deliberately unmanaged: they stay in the Railway dashboard, never in this file.
// This repository manages only its own resources in the environment. Other
// repositories (mnemopay-gateway, gridstamp, ...) export their own partial name.
// See https://docs.railway.com/infrastructure-as-code#multi-repo-projects
//
// Both services below are deployed from this repo with `railway up -s <service>` and
// build the hosted dashboard (dashboard/Dockerfile). Each keeps its SQLite store on a
// /data volume: never drop the volumes from this file, a plan without them detaches them.
export const partial = "mnemopay-sdk-dashboard";
export default defineRailway(() => {
  const mnemopayLandingVolume = volume("mnemopay-landing-volume", { alerts: { usage: { "100": {}, "80": {}, "95": {} } }, allowOnlineResize: true, region: "europe-west4-drams3a", sizeMB: 5000 });
  const mnemopayMcpVolume = volume("mnemopay-mcp-volume", { alerts: { usage: { "100": {}, "80": {}, "95": {} } }, allowOnlineResize: true, region: "europe-west4-drams3a", sizeMB: 5000 });
  const mnemopayLanding = service("mnemopay-landing", {
    build: { buildEnvironment: "V3", builder: "DOCKERFILE", dockerfilePath: "dashboard/Dockerfile" },
    start: "node server.js",
    healthcheck: "/healthz",
    healthcheckTimeout: 120,
    replicas: { "europe-west4-drams3a": 1 },
    domains: ["dashboard.mnemopay.com"],
    volumeMounts: { "/data": mnemopayLandingVolume },
  });
  const mnemopayMcp = service("mnemopay-mcp", {
    build: { buildEnvironment: "V3", builder: "DOCKERFILE", dockerfilePath: "dashboard/Dockerfile" },
    start: "node server.js",
    healthcheck: "/healthz",
    healthcheckTimeout: 120,
    replicas: { "europe-west4-drams3a": 1 },
    domains: [{ domain: "substrate.mnemopay.com", port: 3200 }],
    volumeMounts: { "/data": mnemopayMcpVolume },
  });

  return project("mnemopay-gateway", {
    variables: { managed: false },
    resources: [mnemopayLanding, mnemopayMcp, mnemopayLandingVolume, mnemopayMcpVolume],
  });
});
