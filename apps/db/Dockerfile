# Banco do compose. A imagem oficial (pinada por digest) atrasa em relacao ao Alpine: o
# libxml2 2.13.9-r3 saiu no v3.24/main em 20/11 e o rebuild oficial do Postgres de 22/11
# ainda trazia o r2. O apk upgrade na montagem pega a correcao, como o web e a API ja fazem;
# o Trivy semanal continua sendo a rede de seguranca.
FROM postgres:19-alpine@sha256:cac45fb483caee3668946088a1c0532db89d5285c28dbfeac889b4068296e06f

# A imagem oficial roda como root e o entrypoint larga o root com o gosu; o upgrade nao muda
# isso. Sem COPY: o contexto e vazio de proposito.
RUN apk upgrade --no-cache
