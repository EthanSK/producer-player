# Licensing scope and release policy

## Current source offer

Ethan-owned first-party material identified below is offered under the
[Ethan Source-Available No-Sale Terms 1.1](LICENSE). These source-available terms permit internal business use,
modification and sharing without charge under their conditions. Selling the
covered software, charging for hosted access or including it in a paid bundle
requires a separate written commercial licence from Ethan.

## Covered material and exclusions

The current offer covers only first-party code and documentation whose copyright
Ethan Sarif-Kattan owns or has authority to license. No ownership is inferred
merely from a repository name, a Git commit author, or an automated contribution.
Third-party libraries, copied code, dependencies, vendor SDKs, fonts, icons,
photographs, models, trademarks, data, and model weights keep their own terms.
Their notices must be retained, including for files distributed inside a build.
Generated output inherits any applicable source-material terms.

Repository-specific exclusions identified in this change:
- `ffmpeg-static` and its separately executed FFmpeg binary retain their GPL terms. Review corresponding-source and notice obligations for every shipped binary; this offer does not restrict their resale.
- Third-party audio plug-ins, SDKs, codecs and model assets retain their own licenses.

These exclusions are not an assertion that all other content is solely owned.
If additional third-party material or a co-owner is found, preserve their rights
and establish permission before applying a different license to that material.

## Earlier versions

The previous [Apache 2.0 with Commons Clause v1.0 offer](LICENSES/apache-2.0-with-commons-clause-v1.0.txt)
is preserved verbatim from [the pre-adoption source](https://github.com/EthanSK/producer-player/blob/c2c448d0ce19e916629281d5b9f0c231cee3ea00/LICENSE).
Valid earlier permissions continue for the material they covered.

On 2026-11-03, the current source offer changed from the custom Ethan
Source-Available No-Sale Terms 1.0 to Apache License 2.0 with Commons Clause
v1.0. The former offer is preserved verbatim at
[LICENSES/ethan-no-sale-1.0.txt](LICENSES/ethan-no-sale-1.0.txt).
Valid permissions already granted under it remain valid for the material they cover.

The audited pre-change source snapshot is
[`0e7f0839348150dd23739953d38eee1dfd8c27a9`](https://github.com/EthanSK/producer-player/tree/0e7f0839348150dd23739953d38eee1dfd8c27a9).
The previous root license is preserved verbatim at [LICENSES/prior-project-license.txt](LICENSES/prior-project-license.txt). All valid earlier licenses remain available for the material they cover,
including the right to sell under an earlier MIT grant where applicable.
Existing tags, releases and downloaded binaries have not been rewritten or
relicensed. The new terms apply only to the extent a recipient does not already
have an independent permission for the same material.

## Future contributions and releases

- Keep `LICENSE` and this scope document with distributed source and include
  them in the next binary or package release, alongside every applicable
  dependency license and notice. Do not retag or replace old release assets.
- Record the exact source commit, license version and exception list for a
  release. Do not call the combined product open source or promise exclusive
  commercial rights in previously licensed or third-party material.
- Before merging another person's contribution, record their express written
  permission for the proposed distribution and for any intended separate
  commercial licensing. A pull request or commit identity alone does not prove
  assignment or commercial relicensing consent. Until permission is recorded,
  retain the contributor's existing terms or keep the contribution separate.
- Before selling a combined build, review every shipped dependency, model,
  asset, and contributor grant. Copyleft components cannot be relicensed by
  placing this license next to them. Obtain the necessary permissions or
  keep those components under compatible separate terms.

## Published terms and provenance

The complete, public text for this project is checked in as [LICENSE](LICENSE).
It is copied verbatim from the private canonical repository
`EthanSK/ethan-source-available-no-sale-terms`, tag `v1.1`, commit
`422f7918e373e93d2b8ee9231c019cebc168ed44`. The LICENSE SHA-256 is
`8f97e9471627b528a3f2b9e1d959c375b87637fa5d352e9f91e9b945b0740bee`.
