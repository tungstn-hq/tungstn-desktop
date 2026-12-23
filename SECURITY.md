# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately through GitHub's Private Vulnerability Reporting:

- https://github.com/tungstn-hq/tungstn-desktop/security/advisories/new

Do **not** open a public GitHub issue for an unpatched security vulnerability.

### What to include

- Affected version (from **Settings → About**), commit hash, operating system, and architecture
- Clear reproduction steps, impact assessment, and any proof-of-concept inputs
- Whether the issue requires a malicious homeserver, untrusted message/event, compromised peer in a MatrixRTC/LiveKit call, or local access

### What not to include

- Real account credentials, access tokens, recovery keys, device keys, or private conversations
- Raw production databases or unredacted session files

Use disposable accounts and synthetic fixtures whenever possible.

## Supported Versions

Security fixes target the latest published release of Tungstn Desktop and the `main` branch.

| Version | Supported |
| --- | --- |
| Latest release / `main` | Yes |
| Older packaged builds | No |

## Scope & Technical Details

For Tungstn's IPC trust boundary, renderer sandbox, local storage encryption, SSRF protections, and historical hardening record, see [docs/SECURITY.md](docs/SECURITY.md).

Vulnerabilities originating solely in upstream dependencies (such as Electron/Chromium, `matrix-sdk`, LiveKit/WebRTC, FFmpeg, Exiv2, or `sharp`/`libvips`) are still welcome if they affect Tungstn Desktop so we can assess impact and update pinned versions.
