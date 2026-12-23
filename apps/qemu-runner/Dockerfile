# syntax=docker/dockerfile:1
# Runner QEMU do DeepLook com build customizada (stealth) do QEMU.
#
# O binario e compilado do fonte pinado (QEMU 11.1.4) com um conjunto minimo de patches:
#   0001 ACPI OEM ID/table ID (sai "BOCHS"/"BXPC")
#   0002 remove o dispositivo ACPI QEMU0002 (fw_cfg)
# A VGA fica com os IDs de estoque (1234:1111): trocar o vendor/device fez o Windows nao
# inicializar o display neste template. A option ROM (SeaVGABIOS 1.17.0) e recompilada com
# strings VBE neutras; o OVMF/EDK2 e compilado com PCDs Dell, BGRT DELL/CBX3 e logo preto.
# O restante do stealth e configuracao (SMBIOS, CPU flags, dispositivos), em QEMU_* no .env.
# SeaVGABIOS da mesma versao do SeaBIOS do QEMU, com as strings da VBE/debug trocadas.
FROM debian:bookworm-slim AS vgabios-build

RUN apt-get update \
  && apt-get install -y --no-install-recommends git build-essential python3 ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN git clone --depth 1 --branch rel-1.17.0 https://github.com/coreboot/seabios.git /src/seabios
COPY firmware/vgabios /src/fw-vgabios
RUN /src/fw-vgabios/patch-vgabios.sh /src/seabios \
  && mkdir -p /src/seabios/out-vga \
  && cp /src/fw-vgabios/vgabios.config /src/seabios/out-vga/.config \
  && make -C /src/seabios PYTHON=python3 KCONFIG_CONFIG=/src/seabios/out-vga/.config OUT=/src/seabios/out-vga/ oldnoconfig \
  && make -C /src/seabios PYTHON=python3 KCONFIG_CONFIG=/src/seabios/out-vga/.config OUT=/src/seabios/out-vga/ all

# OVMF (EDK2) customizado: PCDs de ACPI/firmware, logo neutro e versao 2.18.0.
FROM debian:bookworm-slim AS ovmf-build

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    git build-essential nasm acpica-tools uuid-dev python3 ca-certificates \
  && rm -rf /var/lib/apt/lists/*

RUN git clone --depth 1 --branch edk2-stable202508 https://github.com/tianocore/edk2.git /src/edk2 \
  && cd /src/edk2 \
  && git submodule update --init --depth 1
COPY firmware/ovmf /src/fw-ovmf
RUN /src/fw-ovmf/patch-ovmf.sh /src/edk2 \
  && cd /src/edk2 \
  && make -C BaseTools -j"$(nproc)" \
  && . ./edksetup.sh BaseTools \
  && build -a X64 -t GCC5 -b RELEASE -p OvmfPkg/OvmfPkgX64.dsc \
    -D FD_SIZE_4MB -D FIRMWARE_VER=2.18.0

FROM debian:bookworm-slim AS qemu-build

ARG DEBIAN_FRONTEND=noninteractive
ARG QEMU_VERSION=11.1.4

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    build-essential \
    ca-certificates \
    curl \
    xz-utils \
    patch \
    pkg-config \
    python3 \
    python3-pip \
    libglib2.0-dev \
    libpixman-1-dev \
    zlib1g-dev \
    libslirp-dev \
    libseccomp-dev \
    libcap-ng-dev \
    libaio-dev \
    liburing-dev \
    libattr1-dev \
    libgnutls28-dev \
    libjpeg-dev \
    libpng-dev \
    libnuma-dev \
    libfdt-dev \
    libelf-dev \
    libpmem-dev \
    libzstd-dev \
    liblzo2-dev \
    libsnappy-dev \
    libbz2-dev \
  && rm -rf /var/lib/apt/lists/* \
  && python3 -m pip install --no-cache-dir --break-system-packages 'meson==1.5.2' ninja

ADD --checksum=sha256:2ec793f6eb71425797906837e05f7539df2ba580810d5bcfcbb06f2dc9b07458 \
  https://download.qemu.org/qemu-${QEMU_VERSION}.tar.xz /tmp/qemu.tar.xz
RUN mkdir -p /src/qemu \
  && tar -xf /tmp/qemu.tar.xz -C /src/qemu --strip-components=1 \
  && rm -f /tmp/qemu.tar.xz

COPY --from=vgabios-build /src/seabios/out-vga/vgabios.bin /src/qemu/pc-bios/vgabios-stdvga.bin
COPY qemu/patches /src/patches
RUN cd /src/qemu \
  && for patch in /src/patches/*.patch; do echo "aplicando $patch"; patch -p1 --batch < "$patch"; done

RUN cd /src/qemu \
  && ./configure \
    --prefix=/opt/qemu \
    --target-list=x86_64-softmmu \
    --enable-kvm \
    --enable-vnc \
    --enable-seccomp \
    --enable-tpm \
    --enable-slirp \
    --enable-tools \
    --disable-docs \
    --disable-guest-agent \
    --disable-guest-agent-msi \
    --disable-spice \
    --disable-gtk \
    --disable-sdl \
    --disable-sdl-image \
    --disable-opengl \
    --disable-curses \
    --disable-vte \
    --disable-dbus-display \
    --disable-vhost-user \
    --disable-vhost-vdpa \
    --disable-vhost-kernel \
    --disable-vhost-net \
    --disable-vhost-crypto \
    --disable-vhost-user-blk-server \
    --disable-linux-user \
    --disable-bsd-user \
    --disable-capstone \
    --disable-plugins \
    --disable-werror \
  && make -j"$(nproc)" \
  && make install

# Gateway da rede simulada da VM (gateway/README.md): um binario estatico em Go.
FROM golang:1.27-bookworm AS netgw-build
WORKDIR /src
COPY gateway/go.mod gateway/go.sum ./
RUN go mod download
COPY gateway/*.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags "-s -w" -o /netgw .

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
# Bibliotecas de runtime do QEMU 11 + OVMF/swtpm/genisoimage. O binario do QEMU fica em
# /opt/qemu; o qemu-system do Debian nao e instalado (a build customizada e a unica).
RUN apt-get update \
  && apt-get upgrade -y --no-install-recommends \
  && apt-get install -y --no-install-recommends \
    libglib2.0-0 \
    libpixman-1-0 \
    zlib1g \
    libslirp0 \
    libseccomp2 \
    libcap-ng0 \
    libaio1 \
    liburing2 \
    libattr1 \
    libgnutls30 \
    libjpeg62-turbo \
    libpng16-16 \
    libnuma1 \
    libfdt1 \
    libpmem1 \
    libzstd1 \
    liblzo2-2 \
    libsnappy1v5 \
    libbz2-1.0 \
    libtinfo6 \
    ovmf \
    swtpm \
    genisoimage \
    python3 \
    curl \
    ca-certificates \
    unzip \
    p7zip-full \
    tini \
  && rm -rf /var/lib/apt/lists/* \
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg

COPY --from=qemu-build /opt/qemu /opt/qemu
# OVMF customizado (o pacote ovmf do Debian entra antes; estes sobrescrevem os arquivos).
COPY --from=ovmf-build /src/edk2/Build/OvmfX64/RELEASE_GCC5/FV/OVMF_CODE.fd /usr/share/OVMF/OVMF_CODE_4M.fd
COPY --from=ovmf-build /src/edk2/Build/OvmfX64/RELEASE_GCC5/FV/OVMF_VARS.fd /usr/share/OVMF/OVMF_VARS_4M.fd

ENV PATH=/opt/qemu/bin:$PATH \
  QEMU_BIN=/opt/qemu/bin/qemu-system-x86_64 \
  QEMU_IMG=/opt/qemu/bin/qemu-img

WORKDIR /app
COPY package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=netgw-build /netgw /opt/netgw/netgw

RUN mkdir -p /var/lib/deeplook \
  && chown -R node:node /var/lib/deeplook
USER node
EXPOSE 8006
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "dist/index.js"]
