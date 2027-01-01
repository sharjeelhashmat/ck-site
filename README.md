# market-data

Snapshots of the public, read-only market answers of the site's Worker (https://ck-lead-worker.sharjeelhashmat.workers.dev).
The snapshot job of .github/workflows/market-data-sync.yml on phase2-site writes them after every sync (twice a day).
These are the LATEST figures, for posts and drafts. The website shows its own monthly copy, published on the 5th of each
month for the previous month, so the site's figures can be older than these. This is an orphan branch: it shares no history with the site and holds only this README and data/market/*.json.
Do not edit it by hand; the next snapshot replaces every file.

| File | Worker endpoint | Raw URL |
| --- | --- | --- |
| data/market/status.json | GET /market/status | https://raw.githubusercontent.com/sharjeelhashmat/ck-site/market-data/data/market/status.json |
| data/market/areas-ytd.json | GET /market/areas?period=ytd&view=latest | https://raw.githubusercontent.com/sharjeelhashmat/ck-site/market-data/data/market/areas-ytd.json |
| data/market/areas-mtd.json | GET /market/areas?period=mtd&view=latest | https://raw.githubusercontent.com/sharjeelhashmat/ck-site/market-data/data/market/areas-mtd.json |
| data/market/launches.json | GET /market/launches?view=latest | https://raw.githubusercontent.com/sharjeelhashmat/ck-site/market-data/data/market/launches.json |
| data/market/new-projects.json | (from datadubai.ae, see below) | https://raw.githubusercontent.com/sharjeelhashmat/ck-site/market-data/data/market/new-projects.json |
| data/market/manifest.json | (written by the job) | https://raw.githubusercontent.com/sharjeelhashmat/ck-site/market-data/data/market/manifest.json |

Each file with a Worker endpoint is the Worker's answer byte for byte, unchanged. Dubai year to date totals are in areas-ytd.json under
dubai.ytd (sales_bn, total_bn, mortgages_bn, as_of); the top 8 Dubai areas are in dubai.top8. Abu Dhabi year to date
figures are in launches.json under abu_dhabi. This month so far, by area, is in areas-mtd.json (partial is true until
the month is complete; it has no change against last year, because a part month is not comparable with a whole one).

When areas-ytd.json has backup_from (YYYY-MM), Data.Dubai's official feed was unavailable: the Dubai figures for that month
onward come from Data Dubai (datadubai.ae), from Dubai Land Department open data, CC BY 4.0. Credit it when you reuse them.

new-projects.json is a second view of new Dubai projects: how many DLD registered in the 90 days to as_of, and their
units. Use it when launches.json's dubai.as_of is older. It counts by registration date, launches.json by project start
date: never compare, add or mix the two. Say "registered with DLD in the 90 days to <as_of>", credit its source_label and
link its source_url. as_of is the source's last import of the project register (weekly). If a refresh fails, the last good
copy stays, so check as_of. It is not on the website.

manifest.json holds the schema version, fetched_at (when the job read the Worker), the Worker's address, as_of (the
date of the newest Dubai transaction data) with the as_of date of every source, and each file's endpoint and sha256.
A commit is made only when a data file or this README changes, so fetched_at is the time of the last change, not of
the last check. raw.githubusercontent.com may serve a copy up to 5 minutes old.
