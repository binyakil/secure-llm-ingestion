# Claims review view (Airtable)

A presentation recipe for reviewing delivered claims in an Airtable test table. It uses existing fields and does not change the pipeline schema. View configuration is done in Airtable itself; no credential change is needed.

1. Create a grid view named **Claims review** on the claims test table.
2. Filter the source field (`Quelle` in the reference schema) to **YouTube**. During acceptance, add an OR group with the reviewed **Source ID** values so older, unreviewed test candidates stay out of the view.
3. Sort by **Source Published @** descending; optionally group by **Forwarded From**.
4. Show these columns, in order, with a tall row height: Source Published @, Quelle (source), Forwarded From, Asset, Claim Type, Richtung (direction), Macro Condition, Conditions, Evidence Quote, Video URL, Time Horizon, Entry/SL/TP.

Keep **Claim Key** and **Source ID** available for troubleshooting. Hide the chart, risk/reward and order flags (extraction leaves them false) and never repurpose them as a "reviewed" marker.

Read **Macro Condition** and **Conditions** together: they carry the assertion's meaning, qualifications and sequence. A null asset, price or direction means unknown; a number in an observation is not automatically an entry. The publication timestamp belongs to the source, not the collection run.

Use **Video URL** to compare a record with the original. Stored evidence is an exact excerpt of at most 20 words from the native transcript. It does not establish that the assertion is true or that an unseen chart supports it; visual content is deferred.

Missing transcripts, empty extractions, failed work and pending deliveries live in the separate n8n source/work tables and never appear as fake claim rows, so this view alone is not a completeness report.
