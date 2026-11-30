#include <stdio.h>
#include <stddef.h>

/*
 * MemoFlow 合成验收夹具（中文 + 非 BMP 数学符号 𝕏 矩阵运算与指针退化）
 * 用于验证 UTF-8 解码、UTF-16 偏移锚点还原与源码只读展示。
 */
static void inspect_decay(int *ptr) {
    printf("Inside function sizeof(ptr) = %zu\n", sizeof(ptr));
}

int main(void) {
    int matrix_row[4] = {1, 2, 3, 4};
    /* 注意：数组名在 sizeof(arr) 与 &arr 中不退化为指向首元素的指针 */
    printf("sizeof(matrix_row) = %zu, &matrix_row + 1 offset = %td\n",
           sizeof(matrix_row),
           (char *)(&matrix_row + 1) - (char *)(&matrix_row));
    inspect_decay(matrix_row);
    return 0;
}
