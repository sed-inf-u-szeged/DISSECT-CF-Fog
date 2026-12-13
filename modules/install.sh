#!/bin/bash

fail() {
  local status=$1
  shift
  printf 'Installation failed while %s [exit code %s].\n' "$*" "$status" >&2
  exit "$status"
}

# 1. Find the project from the script location, not the current directory.
script_dir=${BASH_SOURCE[0]%/*}
if [[ "$script_dir" == "${BASH_SOURCE[0]}" ]]; then
  script_dir=.
fi
MODULES_DIR=$(cd -- "$script_dir" && pwd -P) || fail $? 'finding the modules directory'
ROOT_DIR=$(cd -- "$MODULES_DIR/.." && pwd -P) || fail $? 'finding the root Maven project'

# 2. Find Java and verify that a JDK 11 or newer is available.
if [[ -n "$JAVACMD" ]]; then
  java_cmd=$JAVACMD
elif [[ -n "$JAVA_HOME" && -x "$JAVA_HOME/bin/java" ]]; then
  java_cmd=$JAVA_HOME/bin/java
else
  java_cmd=java
fi

javac_cmd=javac
if [[ -n "$JAVA_HOME" && -x "$JAVA_HOME/bin/javac" ]]; then
  javac_cmd=$JAVA_HOME/bin/javac
fi

java_version_output=$("$java_cmd" -Xms32M -Xmx32M -version 2>&1) || fail $? 'checking Java (install JDK 11 or higher)'
if [[ "$java_version_output" =~ version[[:space:]]+\"(1\.)?([0-9]+) ]]; then
  java_version=${BASH_REMATCH[2]}
else
  fail 1 'determining the Java version (install JDK 11 or higher)'
fi
"$javac_cmd" -version >/dev/null 2>&1 || fail $? 'checking javac (install JDK 11 or higher)'
if (( java_version < 11 )); then
  fail 1 'checking Java (JDK 11 or higher is required)'
fi

# 3. Read the required Node.js version and use it for the webapp builds.
read_choice() {
  local tool=$1 choice
  read -r -p "Download a portable $tool version? (Y/N) " choice || return 1
  [[ "$choice" =~ ^[Yy]$ ]]
}

tool_dir=
cleanup() {
  if [[ -n "$tool_dir" ]]; then
    rm -rf -- "$tool_dir"
  fi
}
trap cleanup EXIT

install_portable_tool() {
  local url=$1 distribution=$2
  if [[ -z "$tool_dir" ]]; then
    tool_dir=$(mktemp -d "${TMPDIR:-/tmp}/dissect-install.XXXXXXXX") || return $?
  fi
  local archive="$tool_dir/$distribution.tar.gz"
  printf 'Downloading %s...\n' "$url"
  wget -O "$archive" "$url" || return $?
  tar -xzf "$archive" -C "$tool_dir" || return $?
  [[ -x "$tool_dir/$distribution/bin/node" && -x "$tool_dir/$distribution/bin/npm" ]] || return 1
}

node_version=$(cat -- "$ROOT_DIR/.nvmrc") || fail $? 'reading the Node.js version from .nvmrc'
if [[ ! "$node_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  fail 1 'reading the Node.js version (.nvmrc must contain one exact version)'
fi
node_version=v$node_version
installed_node=$(node --version 2>/dev/null)
if [[ "$installed_node" != "$node_version" ]] || ! command -v npm >/dev/null 2>&1; then
  printf 'Node.js %s with npm is required (found: %s).\n' "$node_version" "${installed_node:-none}"
  read_choice Node.js || fail 1 "locating Node.js $node_version and npm"
  case $(uname -m) in
    x86_64) node_arch=x64 ;;
    aarch64|arm64) node_arch=arm64 ;;
    *) fail 1 'setting up portable Node.js (install Node.js and npm manually on this architecture)' ;;
  esac
  node_dist=node-$node_version-linux-$node_arch
  install_portable_tool "https://nodejs.org/dist/$node_version/$node_dist.tar.gz" "$node_dist" || fail $? 'setting up portable Node.js and npm'
  export PATH="$tool_dir/$node_dist/bin:$PATH"
fi

run_step() {
  local step=$1 directory=$2
  shift 2
  printf '%s...\n' "$step"
  (cd -- "$directory" && "$@") || fail $? "$step"
}

# 4. Build the simulator, executor and frontend; install backend dependencies.
# Keep the Java release declared in the Maven projects.
run_step 'Building the root Maven project' "$ROOT_DIR" sh "$ROOT_DIR/mvnw" clean install
run_step 'Building the executor' "$MODULES_DIR/executor" sh "$ROOT_DIR/mvnw" clean package
run_step 'Installing frontend dependencies' "$MODULES_DIR/webapp/frontend" npm install
run_step 'Building the frontend' "$MODULES_DIR/webapp/frontend" npm run build
run_step 'Installing backend dependencies' "$MODULES_DIR/webapp/backend" npm install

printf 'All dependencies installed successfully!\n'
