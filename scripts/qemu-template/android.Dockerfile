# Ferramentas para montar o template Android (build-android.sh) e o qemu-guest-agent que vai nele.
FROM debian:bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates curl p7zip-full xz-utils e2fsprogs dosfstools mtools gdisk qemu-utils ovmf \
    systemd-boot-efi qemu-guest-agent \
  && rm -rf /var/lib/apt/lists/*
