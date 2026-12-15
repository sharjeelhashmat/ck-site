# ci-status

Written by the ci-status job at the end of each watched workflow (.github/scripts/ci-status.mjs on phase2-site), so the
Housekeeping task can read CI health from raw.githubusercontent.com. This is an orphan branch: it holds only this README
and status/<workflow>.json, one file per workflow, each with its newest runs (newest first). result is the overall
result of the run: failure if any job failed, else cancelled if any was cancelled, else skipped if every job was
skipped, else success. A file that is missing means that workflow has not finished a run since the writer was added.
