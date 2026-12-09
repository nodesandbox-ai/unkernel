# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Pinned inputs of the Alpine image (build.sh), sourced: the aarch64
# minirootfs, and the packages the build adds (ALPINE_APKS: "FILE SHA256"
# per line, from main of the same release: doas, and doas-sudo-shim, its
# `sudo` command; then what a coding agent expects of a machine, with what
# those need: bash, git, curl, jq, less, zstd, libgcc and libstdc++). ALPINE_TARBALL=file overrides the download.
ALPINE_VERSION=3.24.4
ALPINE_TARBALL_NAME="alpine-minirootfs-$ALPINE_VERSION-aarch64.tar.gz"
ALPINE_URL="https://dl-cdn.alpinelinux.org/alpine/v${ALPINE_VERSION%.*}/releases/aarch64/$ALPINE_TARBALL_NAME"
ALPINE_SHA256=4b14c18f7e90a063b61462ea1462a5732c154bf6adad594974fe6487cd98a8de
ALPINE_APKS_URL="https://dl-cdn.alpinelinux.org/alpine/v${ALPINE_VERSION%.*}/main/aarch64"
ALPINE_APKS="
doas-6.8.2-r8.apk 7d35ce1a0a76de43f7621e2099e45bfd83e6d8cf667db657633ab1f374d05f72
doas-sudo-shim-0.2.0-r0.apk 731e5a2b9e564c66c10fa98f5db2dc8f8c55ae31017ec5068744d31116691822
bash-5.3.9-r1.apk 95f4f976bdf2f4ca18ff41c32916eb6d7b12a0dae12504d55d04427460d6542f
brotli-libs-1.2.1-r0.apk f802b9d5a329c216f02e73607cb8f662c434767e41686367ac0afcf6d0d45d64
c-ares-1.34.9-r0.apk 1bda7f36597a3f6d616b0c8bd25cd611299bf353ec5ee2ae102e97694885c2f1
curl-8.23.0-r0.apk 3748c544ab475033cb028e415858b8a671ca7d43756e0149732c860588882ced
git-2.54.1-r0.apk 6a9dc5e00013a8daecedd1c2951ec16fc69f0e5ade6847db81e86a9e658323b7
jq-1.8.2-r0.apk 1c146410d19ea643e81414352bc259ef9d2bf75d8c7208334614cca124a13f43
less-702-r0.apk 21cd153170e11b656e2e96c60356cc184f0466879c9d94e35a7e2815c73446a1
libcurl-8.23.0-r0.apk 64ae89f6e5d318ed5209778232191806ce49644ce9e09540b7d7830a5330d127
libexpat-2.11.0-r0.apk cf19455af9c5c9dcd3915294d299f743553855519431bba38577b8c4a23c4373
libgcc-15.2.0-r5.apk 369aaa6e9d099a737bad6dd3e6c2fe7bb1547ca26d22b94ee0411228f709b403
libidn2-2.3.8-r0.apk d02ffda4510652f89c5fb89cd2e7ff721afb0c74e7d75476ad60bebe7ac0ae20
libncursesw-6.6_p20260516-r0.apk 51a7aa4b3ec40b144d0801c0544e0a9f62e2a41d04b6067bb5e95786040741c6
libpsl-0.21.5-r3.apk b31e91371425d5f80c1db5cba2a849956b65c802add0b49de844b2ca961aa8da
libstdc++-15.2.0-r5.apk 2302e766d4e4926038ec166ecb85837ee884576115236ddb565e3a5fca4a11d7
libunistring-1.4.2-r0.apk 58abfcbce2459071c505771a572a79953d6043d72b643ed0d5285ca39cdaf85c
ncurses-terminfo-base-6.6_p20260516-r0.apk e0c546b9461bdce206a90bc720cb69aa4628b5a5b8d908c3e5084e00f28f6a9d
nghttp2-libs-1.70.0-r0.apk 7ef451f4dcdc065aa872c2f3c78b9d9bb4348caa5bcc70dee0c9e1fcf8e4c1fd
oniguruma-6.9.10-r0.apk df2b17f23b16edb362db6cc4750c4e51afe91573616c2c123365b94fdec29036
pcre2-10.49-r0.apk 03efd0b29f7f38deb10a9ccb54f56e19683eb7ac27eb1f347e6dbd2e59ea000d
readline-8.3.3-r1.apk 9f0ae0923c02b0d6aba62e9173542b65396ba3f0efefcbf087ea32f1120e7b34
zstd-1.6.0-r1.apk 4f1eadcfaa4c63dbb4b5560aa7d3103f624207c6274f2b19530aa1f811e3c130
zstd-libs-1.6.0-r1.apk 923a9b5fffbc8272ce65b67fa7f768a9e3ea55c395b36030dc11635f29645eae
"
# ripgrep is in community, which the image's apk does not list until something
# needs it (build.sh): a package of it in apk's world would fail every apk
# command until then. Its program goes into the image as a file instead
# (/usr/bin/rg; libgcc and pcre2, which it links, are packages above).
# `apk add ripgrep` later replaces it.
ALPINE_RIPGREP_URL="https://dl-cdn.alpinelinux.org/alpine/v${ALPINE_VERSION%.*}/community/aarch64/ripgrep-15.1.0-r0.apk"
ALPINE_RIPGREP_SHA256=1bf67cfa4464bc91e1dd1a4f537c40664c473ce92bf16ebba64bc7968d7545eb
