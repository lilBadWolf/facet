// tests/called.json against the board's called_by (firmware/main/text.c). Run by tests/test_called.py.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
char *called_by(const char *text, const char *const *names, int nn);
int main(int argc, char **argv)      // called <text> <name>...: prints ">rest", or "none"
{
    char *r = called_by(argv[1], (const char *const *)argv + 2, argc - 2);
    if (r) printf(">%s", r); else printf("none");
    free(r);
    return 0;
}
