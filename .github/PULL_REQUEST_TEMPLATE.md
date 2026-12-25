## Linked Issue

<!-- External PRs must link an open issue labeled `pr-welcome` (e.g., `Closes #123`) or they will be closed automatically. See CONTRIBUTING.md. -->

Closes #

## Summary

- describe the user-visible or architectural change

## Verification

- list the checks you ran

## Architecture Review

- [ ] This change reduces mixed responsibility, or the added coupling is explicitly justified.
- [ ] New code lands in a feature/domain module by default instead of a generic bucket.
- [ ] Node commands remain dispatch adapters and do not absorb core business logic.
- [ ] Any frontend file approaching or exceeding the 800-line advisory cohesion threshold has been reviewed for split responsibilities or documented justification.
