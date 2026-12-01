### For contributors
- Noise's key derivation in RemoteKit now calls CryptoKit's `HKDF<SHA256>` instead of HKDF composed by hand from HMAC-SHA256, giving the same bytes, so phones and Macs built before and after still pair and connect. `pi2-remote-check` compares it with the Noise specification's own construction on fixed inputs and on random ones from a seed it prints (`--hkdf-seed N`).
