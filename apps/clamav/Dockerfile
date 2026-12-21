# ClamAV do compose: a imagem oficial 1.5 vem com o Alpine desatualizado (busybox/OpenSSL).
# O apk upgrade aplica as correcoes publicadas sem esperar a proxima tag oficial; o entrypoint,
# o usuario, o freshclam e o volume /var/lib/clamav continuam os da imagem base.
FROM clamav/clamav:1.5@sha256:46eb6eaa5c37f92e472b9347090a5bb09f6d2ed57a0fce36af0843ddea98eddd
USER root
RUN apk upgrade --no-cache \
  && rm -rf /var/cache/apk/*
