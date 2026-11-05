// Buggy Calculator
const Calculator = {
    add: (a, b) => { return a + b; },
    subtract: (a, b) => { return a - b; },
    multiply: (a, b) => { return a * b; },
    divide: (a, b) => {
        if (b === 0) {
            console.error("Error: Division by zero!");
return null;
}
// BUG: Should be a / b
 return a / b;
}
};
module.exports = Calculator;