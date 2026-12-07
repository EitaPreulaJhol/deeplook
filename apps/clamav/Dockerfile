# ClamAV do compose: a imagem oficial 1.5 vem com o Alpine desatualizado (busybox/OpenSSL).
# O apk upgrade aplica as correcoes publicadas sem esperar a proxima tag oficial; o entrypoint,
# o usuario, o freshclam e o volume /var/lib/clamav continuam os da imagem base.
FROM clamav/clamav:1.5@sha256:cc5dfc094ba3afcec914ce00a860e9263d24ac6625131fc69c943cdd2bae5f56
USER root
RUN apk upgrade --no-cache \
  && rm -rf /var/cache/apk/*
