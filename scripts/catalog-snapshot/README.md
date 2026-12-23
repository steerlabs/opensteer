# Plugin catalog

Each command explains itself with `--help`. The publish lock covers one machine, so agree on who
publishes before using another.

**Roll back** from the release history in Firebase Hosting. Cached indexes can still point to files
from the newer release, so wait 65 minutes before publishing again, and pass the restored snapshot
as `--previous`.

**New site:** create `opensteer-catalog` in Firebase Hosting and publish with `--first`. Then add
`catalog.opensteer.com`, apply the DNS records Firebase gives you, and keep the ownership TXT record.
