# Earlier generations

These deployment files were made by earlier trees. Work each one from the commit that made it:
this tree refuses them before its schema reads them, and every command does so as it loads the
file. Tests read their raw fields only, as addresses that exist on chain, and check that each one
is refused.

| File | Generation | Made in |
|---|---|---|
| `testnet-own.json` | 1 | 8d54f300 (#101); its bot, app and checks run from bridge-v1 d8748880 or earlier |
| `testnet-pool1.json` | 1 | 6f979c1f (#133); as `testnet-own.json` |
| `testnet-own-g2.json`, `testnet-pool1-g2.json` | 2 | ad29df5d (#229) |
| `testnet-own-g3.json`, `testnet-pool1-g3.json` | 3 | 1a497553 (#335) |
| `testnet-own-g4.json`, `testnet-pool1-g4.json` | 4 | 4fc225e2 (#346) |
| `testnet-own-g5.json`, `testnet-pool1-g5.json` | 5 | 39745f28 (#350) |
| `testnet-own-g6.json`, `testnet-pool1-g6.json` | 6 | 13e33c0c (#361) |
| `testnet-own-g7.json`, `testnet-pool1-g7.json` | 7 | a2b14063 (#367) |
| `testnet-own-g8.json` | 8 | 324529e6 (#524) |

A later commit may have recorded a run in a file (its `bridge` or `tee` section, a description);
`git log --follow` on the file lists them. The rehearsals and tests that need a file in today's
form start from `fixtures/testnet-own.template.json` or `fixtures/testnet-pool1.template.json`.
