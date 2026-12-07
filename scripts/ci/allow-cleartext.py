#!/usr/bin/env python3
"""Lets the app of an AndroidManifest.xml send over plain HTTP.

Usage: allow-cleartext.py <AndroidManifest.xml>
"""
import re
import sys

path = sys.argv[1]
source = open(path).read()
if 'usesCleartextTraffic=' in source:
    source = re.sub(r'android:usesCleartextTraffic="[^"]*"', 'android:usesCleartextTraffic="true"', source)
else:
    source = source.replace('<application', '<application android:usesCleartextTraffic="true"', 1)
open(path, 'w').write(source)
