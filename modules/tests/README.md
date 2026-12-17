# Windows installer test

From the repository root, run:

```powershell
powershell -NoProfile -File .\modules\tests\install-bat.test.ps1
```

The test runs `modules/install.bat` unchanged in a temporary directory, with stub
commands instead of Java, Node.js, Maven and npm. It checks the success path and
then fails each Maven/npm step separately. A failure must be reported on stderr,
return the original exit code, and skip every later step. The test does not build
the project, install dependencies, or download Node.js.
