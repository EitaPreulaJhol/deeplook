# ClamAV do compose: a imagem oficial 1.5 vem com o Alpine desatualizado (busybox/OpenSSL).
# O apk upgrade aplica as correcoes publicadas sem esperar a proxima tag oficial; o entrypoint,
# o usuario, o freshclam e o volume /var/lib/clamav continuam os da imagem base.
FROM clamav/clamav:1.5@sha256:64e30c0bf976198024deb3dc6d5cfe2485fb969c0f73549ba0fdb364b9469614
USER root
RUN apk upgrade --no-cache \
  && rm -rf /var/cache/apk/*
