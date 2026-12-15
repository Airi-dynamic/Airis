# Static semantic fixtures

These deliberately small projects exercise the offline semantic-index adapters. They are docs-owned
inputs, not substitutes for historical repository coverage. Each project declares its controlled
dependencies and is snapshotted by path, mode and content digest before a language service may read it.
Language-service runtimes, standard libraries and type declarations have separately frozen inventories.

Docs-authored sample source is released under the MIT license in `LICENSE`. Vendored upstream type
declarations retain their original licenses and version provenance; they are not relicensed by docs.
The bound reader documents are generated from `srcs/playground/framework/` through
`make author ACTION=playground KIND=framework`. Their results do not establish complete
coverage of historical projects, all backend capabilities, or online PRE publication.
