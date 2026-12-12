# Protocol data attribution

The fixed SPC parameters in `src/constants.ts` and lookup data in `data/` are derived from the MIT-licensed [Samsung Remote for models 2014+](https://github.com/tdudek/samsung-remote-models-2014-and-newer) by Thomas Dudek (2018), which credits the [original Samsung pairing implementation](https://github.com/Ape/samsungctl/issues/22#issuecomment-359063253).

The three binary files contain only the table entries used by the TypeScript implementation. `hello.bin`, `response.bin` and `session.bin` correspond to encTbl, decTbl and keyTransformArray respectively. They contain no user PIN or TV session data.

## MIT License

Copyright (c) 2018 Thomas Dudek

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated documentation files (the "Software"), to deal in the Software without restriction, including without limitation the rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
