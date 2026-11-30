#!/bin/sh
# Compiles and runs the host tests for the firmware's pure-C++ parts.
set -e
cd "$(dirname "$0")"
c++ -std=c++17 -O2 -Wall -Wextra -Werror -o /tmp/test_link test_link.cpp
/tmp/test_link
