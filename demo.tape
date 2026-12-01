# Record with: vhs demo.tape   (https://github.com/charmbracelet/vhs)
# Produces demo.gif from a throwaway repo built by demo/setup.sh.

Output demo.gif

Set Shell "bash"
Set FontSize 16
Set Width 1200
Set Height 640
Set Padding 20
Set TypingSpeed 40ms

Hide
Type `cd "$(sh demo/setup.sh)" && node_modules/.bin/popquiz-ai init --provider none >/dev/null && clear`
Enter
Sleep 1s
Show

Type "git diff --cached --stat"
Enter
Sleep 1500ms

Type "git commit -m 'merge duplicate cart items, add coupons'"
Enter
Sleep 2s

Type "it returns the cart unchanged"
Sleep 500ms
Enter
Sleep 1s

Type "total now takes a coupon and runs it through applyDiscount"
Sleep 500ms
Enter
Sleep 1s

# skip the last one
Enter
Sleep 3s

Type "npx popquiz-ai stats"
Enter
Sleep 3s
