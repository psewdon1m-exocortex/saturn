# Saturn 0.2.21 qualification evidence

The [Package 8 manifest](../package8-0.2.21.json) binds the release source and [reviewed evidence](../package8-0.2.21-evidence.json).

- [API and PostgreSQL](api-runtime.json) cover the Servitor aliases, persisted backup policy and identity conflict.
- [Web](web-runtime.json) covers the backup screens and embedded documentation.
- [Prepared-host receipt](prepared-host-receipt.json) and [test](prepared-host-runtime.json) record signed test-bundle rejection, preparation, refresh and retained credentials in an isolated environment.
- [Native small-file receipt](native-throughput-receipt.json) and [deployed-schema measurement](throughput-receipt.json) record the 50 files/s threshold and retained byte checks.
- [Native metadata](metadata-native.json), [scoped path metadata](metadata-paths.json) and [scoped ID metadata](metadata-ids.json) cover the PostgreSQL catalog and Windows Hyperion reader.

The install fixture uses independent test keys and placeholder image digests. The release workflow qualifies the signed final artifacts and their exact image digests separately.
