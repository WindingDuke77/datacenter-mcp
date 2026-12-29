#!/usr/bin/env node
// Prints the game data DC-Tools is built from, as JSON on stdout. Reads the installed game; writes nothing.
import { dcToolsExport } from './data.js'

console.log(JSON.stringify(dcToolsExport(), null, 1))
