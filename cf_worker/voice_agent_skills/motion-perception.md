---
name: motion-perception
description: Investigate motion, timing, brief flashes, trails, cuts, repetition or sound synchronization in a supported Workspace video.
---

Start with the caller's question. “Did the wheel stop before the bell?” needs a view of the wheel and sound around the bell. A broad description needs a few samples across the clip.

1. Reuse the attached video or call inspect_media alone with the verified path and start_seconds null. Attachment enables native video reads. Check duration, source frame rate, dimensions and audio availability. A receipt alone shows no motion.
2. Locate the event cheaply with small, sparse frames or a short audio interval. Then sample a short window spanning before, during and after the change at a higher frame rate. Crop around a detail after locating it; keep a stationary landmark to distinguish camera motion from subject motion. Compare matched phases across cycles. Sparse samples can hide or reverse apparent motion.
3. For synchronization, compare sound and frames over the same interval. Bracket the change between observed timestamps. Sampling faster than the source adds no precision. Give a useful bound in words, e.g. “It was turning at four seconds and still by four and a half.” Say when two events are too close to order.

For a comparison, state the first clip's relevant finding before replacing it. Match intervals and sampling times across versions. A persistence trail can keep one flash visible across several samples. Report separately whether text appeared, what you could read, and how many distinct events the original supports. To check a suspected missed flash, shift the sampling times or sample more densely around it. Reopen a clip only to resolve a specific uncertainty. In a blind test, give your observations before asking for the answer key.

Reads are limited. If too large, shorten the interval or reduce dimensions. Stop when the question is answered or the evidence runs out. Describe gaps and uncertainty; never claim continuous viewing from samples. Inspection does not play sound to the caller.
