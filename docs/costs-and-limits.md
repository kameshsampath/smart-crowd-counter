# Costs and limits

> [!WARNING]
> This is a shared demo. All app users see the same photo library, and a confirmed reset deletes it for everyone. Restrict access before use.

- Inference is local and free, but slow. Model choice and GPU availability dominate latency.
- Counts are AI estimates, not attendance records. Totals across photos are not unique attendees, and hands-up percentage is not a general engagement metric.
- Open vision models count crowds less accurately than frontier hosted models. Treat estimates as rough.
- The dashboard describes the page on screen, not the whole library. Collection-wide totals would need one read per photo and, for counts, one model call per photo, which is the cost paging exists to avoid. The history table is how you ask those questions, and it is [a deliberate upgrade](analysis-history.md), not a hidden default.
