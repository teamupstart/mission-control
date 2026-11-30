# Go files shipped in published Node packages

Byte-exact copies of the Go sources that two published npm packages ship, taken from their
registry tarballs. `test/worktree-check-inputs.test.ts` installs them into a fixture slot to
prove that the built-in `SHIPPED_NODE_PACKAGE_GO` pins in
`src/server/worktrees/check-inputs.ts` accept the packages' real bytes (issue #1837).

Each copy carries a `.txt` suffix so no Go tooling or language scanner treats it as source; the
test writes it back under its shipped name. `.gitattributes` keeps every byte unchanged on
checkout, because the digests depend on them.

| Package | License | Files |
| --- | --- | --- |
| `flatted` 3.4.4 | ISC, see `flatted-3.4.4/LICENSE` | `golang/pkg/flatted/flatted.go` |
| `aws-cdk` 2.1149.0 | Apache-2.0, see `aws-cdk-2.1149.0/LICENSE` and `NOTICE` | `lib/init-templates/{app,sample-app}/go/%name%.template.go`, `%name%_test.template.go` |

To pin a new version, run `npm pack <name>@<version>`, extract the tarball, copy each `.go`
file here with a `.txt` suffix beside that package's license files, and add the
`shasum -a 256` digest of each file to `SHIPPED_NODE_PACKAGE_GO`.
