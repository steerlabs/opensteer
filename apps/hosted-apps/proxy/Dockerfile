FROM --platform=$BUILDPLATFORM golang:1.26-alpine AS build
ARG TARGETOS=linux
ARG TARGETARCH=amd64
WORKDIR /src
COPY go.mod main.go ./
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" -o /opensteer-app-proxy .

FROM scratch
COPY --from=build /opensteer-app-proxy /opensteer-app-proxy
COPY --from=build /opensteer-app-proxy /usr/local/bin/opensteer-app-proxy
ENTRYPOINT ["/usr/local/bin/opensteer-app-proxy"]
