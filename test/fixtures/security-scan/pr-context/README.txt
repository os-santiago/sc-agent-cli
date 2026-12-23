Scanner test data for src/security-scan-workflow.test.ts: base and changed
versions of a source file that the test commits into a temporary git repo
before running the real malware-scan step (pull_request or push mode). Data, not
code: kept outside src/ so the job's own added-line scan does not read them.
