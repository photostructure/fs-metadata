# Sourced by the sanitizer scripts. Defines node_gyp_rebuild, which runs
# `npm run node-gyp-rebuild` against the running Node's own headers when they
# are complete enough to build this addon.
#
# Without --nodedir, node-gyp downloads the headers for the running Node from
# nodejs.org into its cache, which is empty on a fresh CI runner. That download
# has timed out on GitHub's macOS runners and failed the memory-test job. Node
# release tarballs (what actions/setup-node installs) carry the full header set
# under <prefix>/include/node, so build against those.
#
# Builds that link libuv as a shared library, such as Homebrew's node@24, leave
# uv.h out of <prefix>/include/node. uv.h is the one Node header beyond N-API
# that the addon includes (native_job.cpp and owner_only.cpp), so its presence
# decides; without it node-gyp keeps its download.
#
# --nodedir goes on the command line because npm warns that an
# npm_config_nodedir environment variable will be an error in a future major.
node_gyp_rebuild() {
    local node_prefix
    node_prefix="$(dirname "$(dirname "$(node -p process.execPath)")")"
    if [[ -f "$node_prefix/include/node/uv.h" ]]; then
        echo "Building against local Node headers in $node_prefix/include/node"
        npm run node-gyp-rebuild -- --nodedir="$node_prefix"
    else
        npm run node-gyp-rebuild
    fi
}
