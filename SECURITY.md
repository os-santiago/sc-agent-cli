# Security Policy

## Automated Security Measures

This repository implements comprehensive security scanning to protect user data confidentiality and prevent malicious code.

### GitHub Actions Security Workflows

#### 1. Security Vulnerability Scanning (`.github/workflows/security-scan.yml`)

Runs on: Push to main, Pull Requests, Daily at 2 AM UTC

**Scans:**
- ✅ **Dependency Vulnerability Scan** - npm audit for vulnerable packages
- ✅ **CodeQL Analysis** - Advanced security pattern detection
- ✅ **Malware & Backdoor Detection** - Custom pattern matching for:
  - Tracking/telemetry that sends data off the machine (analytics SDKs, beacons, telemetry next to network calls, telemetry endpoints)
  - Data exfiltration attempts
  - Base64 obfuscation
  - eval() usage
  - Credential harvesting
  - Cryptocurrency mining
- ✅ **Secret Scanning** - TruffleHog for exposed credentials
- ✅ **Supply Chain Security** - Dependency confusion attacks
- ✅ **License Compliance** - Blocks GPL licenses
- ✅ **Static Code Analysis** - Hardcoded secrets detection

#### 2. PR Security Checks (`.github/workflows/pr-security-checks.yml`)

Runs on: All Pull Requests

**Checks:**
- ✅ **Dependency Review** - Blocks vulnerable dependencies
- ✅ **Code Diff Analysis** - Detects suspicious changes:
  - New network calls
  - File system operations
  - Environment variable access
- ✅ **Permission Changes** - Alerts on permission system modifications
- ✅ **Backdoor Detection** - Advanced pattern matching:
  - Obfuscated code (hex/unicode escapes)
  - Delayed execution (setTimeout/setInterval)
  - WebSocket connections (unusual for CLI)
  - Command injection risks
- ✅ **Data Exfiltration Prevention** - Blocks:
  - File uploads
  - Clipboard access
  - Screenshot/screen capture
  - System information gathering

---

## What We Protect Against

### 🛡️ Tracking & Telemetry
- No analytics
- No phone-home
- No usage tracking
- No crash reporting without consent
- No telemetry that leaves the machine: no network calls carrying usage or
  run data, no analytics or tracking SDKs, no telemetry endpoints, collectors
  or hostnames

**Allowed:** a content-free run summary that scc writes locally to a file
descriptor the invoking process opened and passes in (`--telemetry-fd` /
`SC_TELEMETRY_FD`, #640). scc itself makes no network call for it. It is off
unless the caller asks for it, contains only counts, durations and closed
enums (no paths, contents, prompts or secrets), and goes only where the
caller directs it. It is in the same category as `--summary-file`.

The `Malware & Backdoor Detection` job has a tripwire for this boundary. It is
a keyword heuristic, and review remains the real control. It flags:

- analytics and tracking SDKs and beacons, and any `@opentelemetry/` package;
- telemetry endpoint, collector, ingest, host, URL, DSN, server, address or
  port settings, and URLs whose address names telemetry;
- the word *telemetry* within three lines (before or after) of a network
  egress call. These include `fetch`, `axios`, `http(s).request/get/post`,
  network modules (`http`, `https`, `http2`, `net`, `dgram`, `tls`, `dns`)
  imported or required with or without `node:`, the `got`, `ky`,
  `superagent`, `needle` and `request` clients, `curl`/`wget`, `dns.`,
  `/dev/tcp`, `XMLHttpRequest`, `WebSocket`, `undici`, `.connect(`, and
  `host:port` literals.

Bare URL literals are not counted as egress. Data sent through a wrapper
function further than three lines from the call, or through an obfuscated
call, is not caught; that is what review is for. Positive and negative
fixtures live in `test/fixtures/security-scan/`, and
`src/security-scan-workflow.test.ts` runs them with `grep -E`.

### 🛡️ Data Exfiltration
- No unauthorized network requests
- No credential harvesting
- No file uploads to external servers
- No clipboard access

### 🛡️ Backdoors & Malware
- No obfuscated code
- No eval() usage
- No cryptocurrency mining
- No remote code execution

### 🛡️ Supply Chain Attacks
- Dependency vulnerability scanning
- License compliance checks
- Dependency confusion protection
- Package integrity verification

---

## Branch Protection

**Main branch is protected:**
- ✅ Requires PR for all changes
- ✅ Requires 1 approving review
- ✅ Requires linear history (no merge commits)
- ✅ Blocks force pushes
- ✅ Blocks branch deletion

**All code changes must:**
1. Pass all security scans
2. Pass CodeQL analysis
3. Pass dependency review
4. Be reviewed by maintainer
5. Have no detected vulnerabilities

---

## Reporting Security Vulnerabilities

If you discover a security vulnerability, please report it via:

**Email:** security@os-santiago.com (preferred)  
**GitHub:** [Create a private security advisory](https://github.com/os-santiago/sc-agent-cli/security/advisories/new)

**Please include:**
- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if any)

**Response time:**
- Critical: 24 hours
- High: 72 hours
- Medium: 1 week
- Low: 2 weeks

---

## Security Best Practices for Contributors

### ✅ DO:
- Use environment variables for sensitive data
- Validate all user input
- Use parameterized queries
- Follow principle of least privilege
- Document security assumptions
- Add tests for security fixes

### ❌ DON'T:
- Hardcode credentials or API keys
- Use eval() or new Function()
- Disable security features
- Add external dependencies without review
- Bypass permission checks
- Add tracking or telemetry that sends data off the machine

---

## Dependency Management

**All dependencies must:**
- Be from npm registry (no git/http sources)
- Have Apache 2.0, MIT, BSD, or ISC license
- Pass npm audit (no high/critical vulnerabilities)
- Be reviewed for necessity

**Blocked licenses:**
- GPL-2.0, GPL-3.0 (copyleft)
- AGPL-3.0 (copyleft)
- Proprietary/Commercial

### Temporary development-tool override

`package.json` pins `minimatch` to `11.0.8` through npm overrides because the
current ESLint and TypeScript-ESLint parents request the affected 10.x line.
This resolves [GHSA-g3hv-75wg-m249](https://github.com/advisories/GHSA-g3hv-75wg-m249)
without changing SCC runtime dependencies. The patched version also includes
the subsequent wildcard compile-time fix released in 11.0.7.

The exception to the license list above is limited to development-only
`minimatch` and its required `@isaacs/nonrecursive-glob-match` dependency,
both distributed under `BlueOak-1.0.0`. Retain their license notices.

Remove the override when the lint-tool parents resolve patched versions without
it. Any update must pass a clean `npm ci`, `npm ls minimatch`, build, unit/coverage
and CLI smoke tests, plus a direct ESLint comparison against the base revision.
The advisory applies to pattern preprocessing with `optimizationLevel >= 2`;
this dependency finding does not establish exploitation in SCC's runtime.

---

## Secrets Management

**Never commit:**
- API keys
- Access tokens
- Passwords
- Private keys
- Database credentials
- OAuth secrets

**GitHub Secret Scanning is enabled:**
- Blocks pushes with detected secrets
- Alerts on exposed credentials
- Requires resolution before merge

---

## Security Audit Trail

All security-related changes are logged:
- GitHub Actions workflow runs
- CodeQL scan results
- Dependency review results
- Secret scanning alerts
- Branch protection events

**View audit logs:**
- https://github.com/os-santiago/sc-agent-cli/security
- https://github.com/os-santiago/sc-agent-cli/actions

---

## Compliance

This project implements:
- ✅ OWASP Top 10 protections
- ✅ CWE/SANS Top 25 mitigations
- ✅ NIST Cybersecurity Framework alignment
- ✅ Secure Software Development Lifecycle (SSDLC)

---

## Versioning

Security fixes are released as:
- **Patch** (x.x.1) - Low severity
- **Minor** (x.1.0) - Medium severity
- **Major** (1.0.0) - High/Critical severity

**Update policy:**
- Security patches released within 7 days
- Critical fixes released within 24 hours
- All releases published to GitHub Releases

---

## License

Security measures and policies are part of this project's Apache 2.0 license.

Copyright 2024-2026 Sergio Canales

---

## References

- [OWASP Top 10](https://owasp.org/www-project-top-ten/)
- [CWE Top 25](https://cwe.mitre.org/top25/)
- [GitHub Security Best Practices](https://docs.github.com/en/code-security)
- [npm Security Guidelines](https://docs.npmjs.com/packages-and-modules/securing-your-code)

---

**Last Updated:** 2026-06-28  
**Security Policy Version:** 1.0
