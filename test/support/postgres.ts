/** Local PostgreSQL and OpenSSL helpers shared by the global test setup and server-specific tests. */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";

export async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

export function binary(name: string): string {
  const candidates = [process.env[`TDAS_TEST_${name.toUpperCase().replace(/-/g, "_")}`]];
  try {
    const bindir = execFileSync("pg_config", ["--bindir"], { encoding: "utf8" }).trim();
    candidates.push(join(bindir, name));
  } catch {}
  candidates.push(name);
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ["--version"], { stdio: "ignore" });
      return candidate;
    } catch {}
  }
  throw new Error(`Tests need ${name} from a local installation on PATH`);
}

export function openssl(args: string[], cwd: string): void {
  execFileSync("openssl", args, { cwd, stdio: "ignore" });
}

export function makeCertificates(dir: string, commonName: string, altNames: string): void {
  openssl(
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=tdas-test-ca",
      "-keyout",
      "ca.key",
      "-out",
      "ca.crt",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-addext",
      "keyUsage=critical,keyCertSign",
    ],
    dir,
  );
  openssl(
    [
      "req",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      `/CN=${commonName}`,
      "-keyout",
      "server.key",
      "-out",
      "server.csr",
    ],
    dir,
  );
  writeFileSync(
    join(dir, "ext.cnf"),
    `subjectAltName=${altNames}\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n`,
  );
  openssl(
    [
      "x509",
      "-req",
      "-in",
      "server.csr",
      "-CA",
      "ca.crt",
      "-CAkey",
      "ca.key",
      "-CAcreateserial",
      "-days",
      "2",
      "-extfile",
      "ext.cnf",
      "-out",
      "server.crt",
    ],
    dir,
  );
  execFileSync("chmod", ["600", join(dir, "server.key")]);
}

/**
 * A self-signed server certificate with no subject alternative names, like a managed server
 * whose certificate names an internal host rather than the address clients use.
 */
export function makeSelfSignedCertificate(dir: string, commonName: string): void {
  openssl(
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      `/CN=${commonName}`,
      "-keyout",
      "server.key",
      "-out",
      "server.crt",
    ],
    dir,
  );
  execFileSync("chmod", ["600", join(dir, "server.key")]);
}

export async function waitFor(check: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`${label} did not start`);
}

export type LocalPostgres = { port: number; process: ChildProcess };

/**
 * Starts a loopback-only PostgreSQL with TLS from `certificateDir`. With `superuserPassword`,
 * TCP clients must authenticate with SCRAM; otherwise every login is trusted.
 */
export async function startPostgres(
  root: string,
  certificateDir: string,
  superuserPassword?: string,
): Promise<LocalPostgres> {
  const data = join(root, "pg");
  const passwordFile = join(root, "superuser-password");
  if (superuserPassword) writeFileSync(passwordFile, superuserPassword, { mode: 0o600 });
  execFileSync(
    binary("initdb"),
    [
      "-D",
      data,
      "-U",
      "tdas",
      "-E",
      "UTF8",
      "--no-instructions",
      ...(superuserPassword
        ? ["--auth-local=trust", "--auth-host=scram-sha-256", `--pwfile=${passwordFile}`]
        : ["--auth=trust"]),
    ],
    { stdio: "ignore" },
  );
  const port = await freePort();
  const child = spawn(
    binary("postgres"),
    [
      "-D",
      data,
      "-p",
      String(port),
      "-k",
      root,
      "-c",
      "listen_addresses=127.0.0.1",
      "-c",
      "ssl=on",
      "-c",
      `ssl_cert_file=${join(certificateDir, "server.crt")}`,
      "-c",
      `ssl_key_file=${join(certificateDir, "server.key")}`,
      "-c",
      "fsync=off",
      "-c",
      "synchronous_commit=off",
      "-c",
      "full_page_writes=off",
      "-c",
      "max_connections=300",
    ],
    { stdio: "ignore" },
  );
  const isready = binary("pg_isready");
  await waitFor(() => {
    try {
      execFileSync(isready, ["-h", "127.0.0.1", "-p", String(port), "-U", "tdas"], {
        stdio: "ignore",
      });
      return true;
    } catch {
      return false;
    }
  }, "Postgres");
  return { port, process: child };
}

export async function stopPostgres(server: LocalPostgres | undefined): Promise<void> {
  if (!server || server.process.exitCode !== null) return;
  const exited = Promise.withResolvers<void>();
  const onExit = () => exited.resolve();
  server.process.once("exit", onExit);
  let timeout: NodeJS.Timeout | undefined;
  try {
    server.process.kill("SIGINT");
    await Promise.race([
      exited.promise,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, 5000);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    server.process.off("exit", onExit);
  }
}
