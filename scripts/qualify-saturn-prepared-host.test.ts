import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";

const repo = fileURLToPath(new URL("../", import.meta.url));
const name = "exocortex-saturn-bootstrap-" + randomUUID().slice(0, 12);
const hash = bytes => createHash("sha256").update(bytes).digest("hex");

it("prepares and refreshes the signed Saturn host fixture while retaining operator configuration and token bytes", () => {
  const fixture = process.env.SATURN_BOOTSTRAP_TEST_FIXTURE;
  assert.ok(fixture && path.isAbsolute(fixture), "Bind an explicit, isolated artifact fixture");
  const root = fs.realpathSync(fixture);
  const builder = JSON.parse(fs.readFileSync(path.join(root, "builder.json"), "utf8"));
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "bundle", "release-manifest.json"), "utf8"));
  assert.match(builder.image, /^sha256:[a-f0-9]{64}$/);
  assert.match(builder.source, /^[a-f0-9]{40}$/);
  assert.equal(manifest.payload.sourceRevision, builder.source);
  assert.equal(manifest.payload.version, "0.2.21");
  assert.equal(manifest.payload.bundle.sha256,
    "sha256:" + hash(fs.readFileSync(path.join(root, "bundle", "saturn-0.2.21.zip"))));

  const template = fs.readFileSync(path.join(repo, "infra", "production", "bootstrap.sh"), "utf8").replaceAll("\r\n", "\n");
  const currentBootstrap = template
    .replace("__SATURN_BOOTSTRAP_RELEASE_VERSION__", "0.2.21")
    .replace("__SATURN_BOOTSTRAP_ED25519_PUBLIC_KEY_BASE64__",
      fs.readFileSync(path.join(root, "bundle", "saturn-ed25519.pem")).toString("base64"))
    .replace("__SATURN_BOOTSTRAP_RSA_PUBLIC_KEY_BASE64__",
      fs.readFileSync(path.join(root, "bundle", "saturn.pem")).toString("base64"));
  assert.equal(fs.readFileSync(path.join(root, "bundle", "bootstrap.sh"), "utf8"), currentBootstrap);

  const readme = fs.readFileSync(path.join(repo, "infra", "production", "README.md"), "utf8");
  assert.match(readme, /Saturn|production/i);
  const installer = fs.readFileSync(path.join(repo, "infra", "production", "install.sh"), "utf8").replaceAll("\r\n", "\n");
  const expectedInstaller = hash(installer);
  const result = execFileSync("docker", [
    "run", "--rm", "--name", name, "--label", "exocortex.qa.scope=saturn-prepared-host",
    "--network", "none", "--cpus", "2", "--memory", "1g", "--pids-limit", "128", "--pull=never",
    "--mount", "type=bind,source=" + root + ",target=/fixture,readonly",
    "--env", "EXPECTED_INSTALLER_SHA256=" + expectedInstaller,
    builder.image, "sh", "/fixture/test-bootstrap.sh",
  ], { encoding: "utf8", timeout: 90000, windowsHide: true });
  const proof = JSON.parse(result.trim().split(/\r?\n/).at(-1));
  assert.equal(proof.status, "PASS_OWNED_BOOTSTRAP_PREPARE_REFRESH");
  assert.equal(proof.sourceInstallerMatches, true);
  assert.equal(proof.tamperedArchiveRefused, true);
  assert.equal(proof.ed25519AndRsaAccepted, true);
  assert.equal(proof.workerSignatureAccepted, true);
  assert.equal(proof.operatorOriginPreserved, true);
  assert.equal(proof.controlAndExportTokenBytesPreserved, true);
  assert.equal(proof.storageKeyBytesPreserved, true);
  assert.equal(proof.productionDeployed, false);
}, 100000);

it("checks the current preparation, ingress and static-host contracts", () => {
  const result = execFileSync(process.execPath, [
    "--test", "--test-reporter=tap", "infra/production/nginx-ingress.test.mjs", "infra/production/static-server.test.mjs",
  ], { cwd: repo, encoding: "utf8", timeout: 30000, windowsHide: true });
  assert.match(result, /# fail 0/);
}, 35000);
